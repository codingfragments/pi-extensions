/**
 * Capture-Excluded Floating macOS HUD Overlay Helper (Item 36b PR 2).
 *
 * Solves the Overlay Paradox: lets the presenter see crisp highlight rings and callout
 * pills directly over target app elements while keeping the recorded video 100% clean!
 *
 * How it stays invisible to recordings:
 * - Zero DOM nodes injected into the app page (invisible to CDP `Page.startScreencast`).
 * - Borderless transparent `NSWindow` with `ignoresMouseEvents = true` (100% click-through)
 *   and `sharingType = .none` (excluded from macOS `ScreenCaptureKit`, OBS, QuickTime).
 * - Exits immediately when `stdin` closes (parent died) or on `SIGTERM`/`SIGINT`.
 *
 * Lifecycle guarantees:
 * - Single-flight `startPromise` + monotonic `daemonGen` prevent overlapping `start()` calls
 *   from spawning orphaned children or letting an old child's exit clobber a newer daemon.
 * - Async `stdin` error handler prevents uncaught `EPIPE` crashes.
 * - Newline-delimited `READY\n` protocol parser; secondary-display-aware callout placement.
 */

import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { swiftcPath } from "./hotkey-macos.ts";
import type { Rect } from "./macos-geometry.ts";

const execFileAsync = promisify(execFile);

export interface HudSupportInfo {
  available: boolean;
  platform: NodeJS.Platform;
  reason?: string;
}

export interface HudShowPayload {
  rect: Rect;
  label?: string;
  accent?: string;
}

export const MACOS_HUD_SWIFT = `import AppKit
import Foundation
import QuartzCore

func parseHexColor(_ hex: String) -> NSColor {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6, let val = UInt64(s, radix: 16) else {
        return NSColor(calibratedRed: 0.388, green: 0.400, blue: 0.945, alpha: 1.0)
    }
    let r = CGFloat((val >> 16) & 0xff) / 255.0
    let g = CGFloat((val >> 8) & 0xff) / 255.0
    let b = CGFloat(val & 0xff) / 255.0
    return NSColor(calibratedRed: r, green: g, blue: b, alpha: 1.0)
}

final class HudOverlayView: NSView {
    var ringRect: NSRect = .zero
    var accent: NSColor = parseHexColor("#6366f1")
    var labelText: String = ""
    var pillAbove: Bool = true

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()
        guard ringRect.width >= 4, ringRect.height >= 4 else { return }

        // Soft outer halo
        let haloPath = NSBezierPath(roundedRect: ringRect.insetBy(dx: -3, dy: -3), xRadius: 12, yRadius: 12)
        accent.withAlphaComponent(0.24).setStroke()
        haloPath.lineWidth = 6
        haloPath.stroke()

        // Crisp accent ring
        let ringPath = NSBezierPath(roundedRect: ringRect, xRadius: 10, yRadius: 10)
        accent.setStroke()
        ringPath.lineWidth = 3
        ringPath.stroke()

        // Optional callout pill
        if !labelText.isEmpty {
            let font = NSFont.systemFont(ofSize: 12, weight: .semibold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: NSColor(calibratedWhite: 0.98, alpha: 1.0),
            ]
            let attrStr = NSAttributedString(string: labelText, attributes: attrs)
            let textSize = attrStr.size()
            let pillW = min(bounds.width - 16, textSize.width + 20)
            let pillH: CGFloat = 26
            let pillX = max(8, min(bounds.width - pillW - 8, ringRect.minX))
            let pillY = pillAbove ? (ringRect.maxY + 8) : max(8, ringRect.minY - pillH - 8)
            let pillRect = NSRect(x: pillX, y: pillY, width: pillW, height: pillH)
            let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: pillH / 2, yRadius: pillH / 2)
            NSColor(calibratedRed: 0.067, green: 0.094, blue: 0.153, alpha: 0.94).setFill()
            pillPath.fill()
            accent.setStroke()
            pillPath.lineWidth = 1.5
            pillPath.stroke()
            let textRect = NSRect(
                x: pillRect.minX + 10,
                y: pillRect.minY + (pillH - textSize.height) / 2 - 0.5,
                width: pillW - 20,
                height: textSize.height
            )
            attrStr.draw(in: textRect)
        }
    }
}

final class HudController {
    let window: NSWindow
    let view: HudOverlayView

    init() {
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.level = .floating
        win.sharingType = .none
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let v = HudOverlayView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        win.contentView = v
        self.window = win
        self.view = v
    }

    func show(qX: CGFloat, qY: CGFloat, qW: CGFloat, qH: CGFloat, label: String, accentHex: String) {
        let primaryH = NSScreen.screens.first?.frame.height ?? 1080
        let pad: CGFloat = 10
        let pillBand: CGFloat = label.isEmpty ? 0 : 40

        // Find the display containing the target rect so secondary monitors above/below primary place the pill cleanly.
        let targetAppKitY = primaryH - (qY + qH)
        let targetCenter = NSPoint(x: qX + qW / 2, y: targetAppKitY + qH / 2)
        let screen = NSScreen.screens.first(where: { $0.frame.contains(targetCenter) }) ?? NSScreen.screens.first
        let spaceAbove = screen.map { $0.visibleFrame.maxY - (targetAppKitY + qH) } ?? qY
        let pillAbove = spaceAbove >= 46

        let winTopQ = qY - pad - (pillAbove ? pillBand : 0)
        let winLeftQ = qX - pad
        let winW = max(qW + pad * 2, label.isEmpty ? 20 : 340)
        let winH = qH + pad * 2 + pillBand
        let appKitY = primaryH - (winTopQ + winH)
        let frame = NSRect(x: winLeftQ, y: appKitY, width: winW, height: winH)

        window.setFrame(frame, display: false)
        view.frame = NSRect(origin: .zero, size: frame.size)
        let ringYInView: CGFloat = pillAbove ? pad : (pad + pillBand)
        view.ringRect = NSRect(x: pad, y: ringYInView, width: qW, height: qH)
        view.accent = parseHexColor(accentHex)
        view.labelText = label
        view.pillAbove = pillAbove
        view.needsDisplay = true
        window.orderFrontRegardless()
    }

    func hide() {
        window.orderOut(nil)
    }
}

signal(SIGTERM) { _ in exit(0) }
signal(SIGINT) { _ in exit(0) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let hud = HudController()

DispatchQueue.global(qos: .userInteractive).async {
    while let line = readLine() {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = obj["action"] as? String else { continue }
        if action == "quit" {
            DispatchQueue.main.async { NSApp.terminate(nil) }
            return
        }
        if action == "hide" {
            DispatchQueue.main.async { hud.hide() }
            continue
        }
        if action == "show",
           let x = obj["x"] as? Double,
           let y = obj["y"] as? Double,
           let w = obj["w"] as? Double,
           let h = obj["h"] as? Double {
            let label = (obj["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let accent = obj["accent"] as? String ?? "#6366f1"
            DispatchQueue.main.async {
                hud.show(qX: CGFloat(x), qY: CGFloat(y), qW: CGFloat(w), qH: CGFloat(h), label: label, accentHex: accent)
            }
        }
    }
    // Stdin EOF -> parent exited; terminate cleanly so no HUD window is orphaned.
    DispatchQueue.main.async { NSApp.terminate(nil) }
}

DispatchQueue.main.async {
    fputs("READY\\n", stdout)
    fflush(stdout)
}
app.run()
`;

const HUD_SOURCE_HASH = crypto
  .createHash("sha256")
  .update(MACOS_HUD_SWIFT)
  .digest("hex")
  .slice(0, 12);

export function hudSupportInfo(): HudSupportInfo {
  if (process.platform !== "darwin") {
    return {
      available: false,
      platform: process.platform,
      reason:
        "Capture-excluded floating HUD overlay is macOS-only; Companion strip shows guides on other OSes.",
    };
  }
  if (!swiftcPath()) {
    return {
      available: false,
      platform: process.platform,
      reason:
        "/usr/bin/swiftc not found (install Xcode Command Line Tools for macOS floating HUD).",
    };
  }
  return { available: true, platform: process.platform };
}

/** Synchronous binary compile/cache helper (kept for direct tests). */
export function ensureMacOsHudBinary(cacheDir?: string): string {
  const compiler = swiftcPath();
  if (!compiler) throw new Error("macOS /usr/bin/swiftc is not available on this host");
  const dir = cacheDir ?? path.join(os.homedir(), ".cache", "demo-recording");
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, `presenter-hud-${HUD_SOURCE_HASH}`);
  if (fs.existsSync(binPath)) return binPath;

  const srcTmp = path.join(dir, `.presenter-hud-${process.pid}-${crypto.randomUUID()}.swift`);
  const binTmp = path.join(dir, `.presenter-hud-${process.pid}-${crypto.randomUUID()}.bin`);
  try {
    fs.writeFileSync(srcTmp, MACOS_HUD_SWIFT, "utf8");
    execFileSync(
      compiler,
      ["-O", "-framework", "AppKit", "-framework", "QuartzCore", srcTmp, "-o", binTmp],
      { stdio: "pipe", timeout: 30_000 },
    );
    fs.chmodSync(binTmp, 0o755);
    try {
      fs.renameSync(binTmp, binPath);
    } catch {
      if (!fs.existsSync(binPath)) throw new Error("failed to install compiled HUD helper");
    }
    return binPath;
  } finally {
    fs.rmSync(srcTmp, { force: true });
    fs.rmSync(binTmp, { force: true });
  }
}

const hudCompileFlight = new Map<string, Promise<string>>();

/** Non-blocking single-flight compile/cache helper for runtime server use. */
export async function ensureMacOsHudBinaryAsync(cacheDir?: string): Promise<string> {
  const compiler = swiftcPath();
  if (!compiler) throw new Error("macOS /usr/bin/swiftc is not available on this host");
  const dir = cacheDir ?? path.join(os.homedir(), ".cache", "demo-recording");
  const binPath = path.join(dir, `presenter-hud-${HUD_SOURCE_HASH}`);
  if (fs.existsSync(binPath)) return binPath;

  const existing = hudCompileFlight.get(binPath);
  if (existing) return existing;

  const task = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const srcTmp = path.join(dir, `.presenter-hud-${process.pid}-${crypto.randomUUID()}.swift`);
    const binTmp = path.join(dir, `.presenter-hud-${process.pid}-${crypto.randomUUID()}.bin`);
    try {
      await fs.promises.writeFile(srcTmp, MACOS_HUD_SWIFT, "utf8");
      await execFileAsync(
        compiler,
        ["-O", "-framework", "AppKit", "-framework", "QuartzCore", srcTmp, "-o", binTmp],
        { timeout: 30_000 },
      );
      await fs.promises.chmod(binTmp, 0o755);
      try {
        await fs.promises.rename(binTmp, binPath);
      } catch {
        if (!fs.existsSync(binPath)) throw new Error("failed to install compiled HUD helper");
      }
      return binPath;
    } finally {
      fs.rmSync(srcTmp, { force: true });
      fs.rmSync(binTmp, { force: true });
      hudCompileFlight.delete(binPath);
    }
  })();
  hudCompileFlight.set(binPath, task);
  return task;
}

export interface StartHudOptions {
  cacheDir?: string;
  readyTimeoutMs?: number;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  spawnOverride?: () => ChildProcess;
}

/** Lifecycle-managed macOS capture-excluded floating HUD process (`stdin` JSON-lines protocol). */
export class MacOsHudDaemon {
  private child: ChildProcess | undefined;
  private childExitPromise: Promise<void> | undefined;
  private ready = false;
  private daemonGen = 0;
  private startFlight: Promise<void> | undefined;

  isRunning(): boolean {
    return Boolean(
      this.ready &&
        this.child &&
        this.child.exitCode === null &&
        this.child.signalCode === null &&
        !this.child.killed,
    );
  }

  private terminateChild(ch: ChildProcess, exitPromise?: Promise<void>): Promise<void> {
    if (ch.exitCode !== null || ch.signalCode !== null) return Promise.resolve();
    const waitExit =
      exitPromise ??
      new Promise<void>((resolve) => {
        ch.once("exit", () => resolve());
      });
    return new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          ch.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1000);
      const sigTermTimer = setTimeout(() => {
        if (ch.exitCode === null && ch.signalCode === null) {
          try {
            ch.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }, 150);
      void waitExit.finally(() => {
        clearTimeout(killTimer);
        clearTimeout(sigTermTimer);
        resolve();
      });
      try {
        if (ch.stdin?.writable && !ch.stdin.destroyed) {
          ch.stdin.write('{"action":"quit"}\n');
          ch.stdin.end();
        }
      } catch {
        // fallback to SIGTERM
      }
    });
  }

  /**
   * Single-flight start: concurrent callers share one startup attempt; `stop()` invalidates
   * `daemonGen` so an interrupted startup always kills its child and never leaves an orphan.
   */
  async start(opts: StartHudOptions = {}): Promise<void> {
    if (this.isRunning()) return;
    if (this.startFlight) return this.startFlight;

    const myGen = ++this.daemonGen;
    const flight = (async () => {
      const prevChild = this.child;
      const prevExit = this.childExitPromise;
      this.child = undefined;
      this.childExitPromise = undefined;
      this.ready = false;
      if (prevChild) {
        await this.terminateChild(prevChild, prevExit);
      }
      if (this.daemonGen !== myGen) {
        throw new Error("macOS HUD start cancelled");
      }

      const binPath = opts.spawnOverride ? "" : await ensureMacOsHudBinaryAsync(opts.cacheDir);
      if (this.daemonGen !== myGen) {
        throw new Error("macOS HUD start cancelled");
      }

      const ch = opts.spawnOverride
        ? opts.spawnOverride()
        : spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
      // Prevent uncaught async EPIPE errors on writable pipe.
      ch.stdin?.on("error", () => {});

      const exitPromise = new Promise<void>((resolve) => {
        if (ch.exitCode !== null || ch.signalCode !== null) resolve();
        else ch.once("exit", () => resolve());
      });

      if (this.daemonGen !== myGen) {
        await this.terminateChild(ch, exitPromise);
        throw new Error("macOS HUD start cancelled");
      }

      this.child = ch;
      this.childExitPromise = exitPromise;
      this.ready = false;

      const timeoutMs = opts.readyTimeoutMs ?? 4000;
      let stderr = "";
      let lineBuf = "";

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) {
            if (this.daemonGen === myGen && this.child === ch) {
              this.ready = false;
              this.child = undefined;
              this.childExitPromise = undefined;
            }
            void this.terminateChild(ch, exitPromise).finally(() => reject(err));
          } else if (this.daemonGen !== myGen || this.child !== ch) {
            void this.terminateChild(ch, exitPromise).finally(() =>
              reject(new Error("macOS HUD start superseded")),
            );
          } else {
            this.ready = true;
            resolve();
          }
        };

        const timer = setTimeout(() => {
          done(new Error(`macOS HUD helper timed out waiting for READY (${timeoutMs} ms)`));
        }, timeoutMs);

        ch.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-2000);
        });
        ch.stdout?.on("data", (chunk: Buffer) => {
          lineBuf += chunk.toString("utf8");
          const parts = lineBuf.split("\n");
          lineBuf = parts.pop() ?? "";
          for (const raw of parts) {
            if (raw.trim() === "READY") {
              done();
              return;
            }
          }
        });
        ch.once("error", (err) => done(err));
        ch.once("exit", (code, sig) => {
          if (!settled) {
            done(
              new Error(
                `macOS HUD helper exited before READY (code=${code}, sig=${sig})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
              ),
            );
            return;
          }
          // Only update shared state if this child is STILL the active daemon generation!
          if (this.daemonGen === myGen && this.child === ch) {
            this.ready = false;
            this.child = undefined;
            this.childExitPromise = undefined;
            opts.onUnexpectedExit?.(code, sig);
          }
        });
      });
    })();

    this.startFlight = flight;
    try {
      await flight;
    } finally {
      if (this.startFlight === flight) {
        this.startFlight = undefined;
      }
    }
  }

  show(payload: HudShowPayload): void {
    if (!this.isRunning() || !this.child?.stdin?.writable || this.child.stdin.destroyed) return;
    const label = (payload.label ?? "").replace(/\s+/g, " ").trim().slice(0, 72);
    const accent =
      payload.accent && /^#[0-9a-fA-F]{6}$/.test(payload.accent.trim())
        ? payload.accent.trim()
        : "#6366f1";
    const line = JSON.stringify({
      action: "show",
      x: Math.round(payload.rect.x),
      y: Math.round(payload.rect.y),
      w: Math.max(4, Math.round(payload.rect.w)),
      h: Math.max(4, Math.round(payload.rect.h)),
      label,
      accent,
    });
    try {
      this.child.stdin.write(`${line}\n`);
    } catch {
      // ignore broken pipe; exit handler cleans up
    }
  }

  hide(): void {
    if (!this.isRunning() || !this.child?.stdin?.writable || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write('{"action":"hide"}\n');
    } catch {
      // ignore
    }
  }

  async stop(): Promise<void> {
    this.daemonGen += 1;
    const pending = this.startFlight;
    const ch = this.child;
    const exitP = this.childExitPromise;
    this.child = undefined;
    this.childExitPromise = undefined;
    this.ready = false;
    if (ch) {
      await this.terminateChild(ch, exitP);
    }
    if (pending) {
      await pending.catch(() => {});
    }
  }
}
