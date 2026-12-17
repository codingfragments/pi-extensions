/**
 * Opt-in macOS Global Hotkey Helper via Carbon `RegisterEventHotKey` (Item 36 PR 2, R4-7).
 *
 * Security & reliability guarantees:
 * - Captures ONLY the 4 exact presenter chords — NEVER sees general keystrokes!
 * - Requires ZERO macOS Input Monitoring / Accessibility permissions!
 * - Passes the bearer token strictly via minimal child process `env` (NEVER on `argv`).
 * - Swift helper verifies `InstallEventHandler == noErr` AND every `RegisterEventHotKey == noErr`
 *   before printing `READY` (exits non-zero otherwise).
 * - Readiness timeout REJECTS and kills the child (never falsely reports enabled!).
 * - Unexpected post-ready crash invokes `onUnexpectedExit` so UI & SSE update immediately!
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface HotkeyChordSpec {
  action: "next" | "prev" | "toggle_pause" | "mark_cut";
  label: string;
  key: string;
}

export const DEFAULT_HOTKEY_CHORDS: readonly HotkeyChordSpec[] = [
  { action: "next", label: "Next cue", key: "Ctrl+Opt+Right" },
  { action: "prev", label: "Previous cue", key: "Ctrl+Opt+Left" },
  { action: "toggle_pause", label: "Pause / resume timer", key: "Ctrl+Opt+Space" },
  { action: "mark_cut", label: "Drop cut marker", key: "Ctrl+Opt+M" },
];

export interface HotkeySupportInfo {
  available: boolean;
  platform: NodeJS.Platform;
  reason?: string;
  chords: readonly HotkeyChordSpec[];
}

export const MACOS_HOTKEY_SWIFT = `import AppKit
import Carbon
import Foundation

enum HotkeyBridge {
    static let navUrlStr = ProcessInfo.processInfo.environment["DEMO_REC_PRESENTER_URL"] ?? ""
    static let token = ProcessInfo.processInfo.environment["DEMO_REC_PRESENTER_TOKEN"] ?? ""
    static let navUrl = URL(string: navUrlStr)
    static let actions: [UInt32: String] = [
        1: "next",
        2: "prev",
        3: "toggle_pause",
        4: "mark_cut",
    ]
    static let session = URLSession(configuration: .ephemeral)

    static func send(_ action: String) {
        guard let url = navUrl, !token.isEmpty else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("Bearer \\(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload = ["action": action, "source": "hotkey"]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        session.dataTask(with: req) { _, _, _ in }.resume()
    }
}

guard HotkeyBridge.navUrl != nil, !HotkeyBridge.token.isEmpty else {
    fputs("missing presenter env\\n", stderr)
    exit(2)
}

var eventType = EventTypeSpec(
    eventClass: OSType(kEventClassKeyboard),
    eventKind: UInt32(kEventHotKeyPressed)
)

let handler: EventHandlerUPP = { _, event, _ in
    var hkId = EventHotKeyID()
    let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hkId
    )
    if status == noErr, let act = HotkeyBridge.actions[hkId.id] {
        HotkeyBridge.send(act)
    }
    return noErr
}

let installStatus = InstallEventHandler(GetEventDispatcherTarget(), handler, 1, &eventType, nil, nil)
guard installStatus == noErr else {
    fputs("InstallEventHandler failed: \\(installStatus)\\n", stderr)
    exit(3)
}

// Modifiers: Ctrl + Option (safe across browsers and editors)
let mods = UInt32(controlKey | optionKey)
let sig: OSType = 0x44525052 // 'DRPR'
// macOS virtual keycodes: Right=124, Left=123, Space=49, M=46
let bindings: [(UInt32, UInt32)] = [(1, 124), (2, 123), (3, 49), (4, 46)]
var refs: [EventHotKeyRef?] = []
for (id, keyCode) in bindings {
    var ref: EventHotKeyRef?
    let hkId = EventHotKeyID(signature: sig, id: id)
    let st = RegisterEventHotKey(keyCode, mods, hkId, GetEventDispatcherTarget(), 0, &ref)
    guard st == noErr else {
        fputs("RegisterEventHotKey failed for chord \\(id): \\(st)\\n", stderr)
        exit(4)
    }
    refs.append(ref)
}

signal(SIGTERM) { _ in exit(0) }
signal(SIGINT) { _ in exit(0) }
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
fputs("READY\\n", stdout)
fflush(stdout)
app.run()
`;

const SOURCE_HASH = crypto
  .createHash("sha256")
  .update(MACOS_HOTKEY_SWIFT)
  .digest("hex")
  .slice(0, 12);

export function swiftcPath(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  for (const candidate of ["/usr/bin/swiftc"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function hotkeySupportInfo(): HotkeySupportInfo {
  if (process.platform !== "darwin") {
    return {
      available: false,
      platform: process.platform,
      reason: "Built-in Carbon global hotkeys are macOS-only; use POST /api/presenter-nav webhook.",
      chords: DEFAULT_HOTKEY_CHORDS,
    };
  }
  if (!swiftcPath()) {
    return {
      available: false,
      platform: process.platform,
      reason:
        "/usr/bin/swiftc not found (install Xcode Command Line Tools, or use /api/presenter-nav webhook).",
      chords: DEFAULT_HOTKEY_CHORDS,
    };
  }
  return {
    available: true,
    platform: process.platform,
    chords: DEFAULT_HOTKEY_CHORDS,
  };
}

/** Compile (or reuse cached) macOS Carbon hotkey helper binary under `~/.cache/demo-recording/`. */
export function ensureMacOsHotkeyBinary(cacheDir?: string): string {
  const compiler = swiftcPath();
  if (!compiler) throw new Error("macOS /usr/bin/swiftc is not available on this host");
  const dir = cacheDir ?? path.join(os.homedir(), ".cache", "demo-recording");
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, `presenter-hotkey-${SOURCE_HASH}`);
  if (fs.existsSync(binPath)) return binPath;

  const srcTmp = path.join(dir, `.presenter-hotkey-${process.pid}-${crypto.randomUUID()}.swift`);
  const binTmp = path.join(dir, `.presenter-hotkey-${process.pid}-${crypto.randomUUID()}.bin`);
  try {
    fs.writeFileSync(srcTmp, MACOS_HOTKEY_SWIFT, "utf8");
    execFileSync(
      compiler,
      ["-O", "-framework", "AppKit", "-framework", "Carbon", srcTmp, "-o", binTmp],
      {
        stdio: "pipe",
        timeout: 30_000,
      },
    );
    fs.chmodSync(binTmp, 0o755);
    try {
      fs.renameSync(binTmp, binPath);
    } catch {
      if (!fs.existsSync(binPath)) throw new Error("failed to install compiled hotkey helper");
    }
    return binPath;
  } finally {
    fs.rmSync(srcTmp, { force: true });
    fs.rmSync(binTmp, { force: true });
  }
}

export interface StartHotkeyOptions {
  navUrl: string;
  token: string;
  cacheDir?: string;
  /** Readiness timeout in ms (default 4000). Rejects & kills helper if `READY` is not printed! */
  readyTimeoutMs?: number;
  /** Callback fired ONLY when the helper exits unexpectedly AFTER becoming ready (never on intentional stop). */
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** Test seam: custom spawner so lifecycle/timeout/crash tests run deterministically on Linux CI too. */
  spawnOverride?: (env: Record<string, string>) => ChildProcess;
}

export class MacOsHotkeyDaemon {
  private child: ChildProcess | undefined;
  private ready = false;
  private stopping = false;

  /** True ONLY after the helper has verified handler + chord registration and emitted READY. */
  isRunning(): boolean {
    return Boolean(this.ready && this.child && this.child.exitCode === null && !this.child.killed);
  }

  private terminateChild(ch: ChildProcess): Promise<void> {
    if (ch.exitCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          ch.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1000);
      ch.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        ch.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async start(opts: StartHotkeyOptions): Promise<void> {
    await this.stop();
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      DEMO_REC_PRESENTER_URL: opts.navUrl,
      DEMO_REC_PRESENTER_TOKEN: opts.token,
    };
    const child = opts.spawnOverride
      ? opts.spawnOverride(env)
      : spawn(ensureMacOsHotkeyBinary(opts.cacheDir), [], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
    this.child = child;
    this.ready = false;
    this.stopping = false;
    const timeoutMs = opts.readyTimeoutMs ?? 4000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.child === child) {
          this.child = undefined;
          this.ready = false;
        }
        void this.terminateChild(child).finally(() => reject(err));
      };
      const timer = setTimeout(() => {
        finishErr(
          new Error(
            `hotkey helper did not become READY within ${timeoutMs} ms${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ""}`,
          ),
        );
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        if (!settled && /(?:^|\r?\n)READY(?:\r?\n|$)/.test(stdoutBuf)) {
          this.ready = true;
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length < 400) stderrBuf += chunk.toString("utf8").slice(0, 400);
      });
      child.once("error", (err) => finishErr(err));
      child.once("exit", (code, sig) => {
        const wasCurrent = this.child === child;
        const wasReady = this.ready;
        if (wasCurrent) {
          this.child = undefined;
          this.ready = false;
        }
        if (!settled) {
          finishErr(
            new Error(
              `hotkey helper failed before READY (${code ?? sig ?? "exit"}): ${stderrBuf.trim() || "registration failed"}`,
            ),
          );
          return;
        }
        if (wasReady && wasCurrent && !this.stopping) {
          opts.onUnexpectedExit?.(code, sig);
        }
      });
    });
  }

  async stop(): Promise<void> {
    const ch = this.child;
    this.child = undefined;
    this.ready = false;
    if (!ch || ch.exitCode !== null) return;
    this.stopping = true;
    try {
      await this.terminateChild(ch);
    } finally {
      this.stopping = false;
    }
  }
}
