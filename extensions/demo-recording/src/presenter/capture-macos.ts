/**
 * Native macOS ScreenCaptureKit Window Capture Helper (Item 36b PR 2 / Roadmap S8).
 *
 * Captures ONLY the managed Playwright Chromium window at native hardware H.264 30/60 fps
 * with clean viewport cropping (`SCStreamConfiguration.sourceRect`), toggleable real OS
 * cursor (`showsCursor`), optional browser/app audio (`capturesAudio`), and automatic
 * exclusion of the floating macOS HUD (`sharingType = .none`).
 *
 * - `--check`: non-intrusive TCC preflight (`CGPreflightScreenCaptureAccess()`), never pops a prompt.
 * - Capture mode: streams `READY <t0EpochMs> <w> <h>` on first frame and `DONE <endEpochMs> <frames>`
 *   on graceful `STOP\n` / EOF / `SIGTERM`.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PresenterCaptureBackend } from "../config.ts";
import { swiftcPath } from "./hotkey-macos.ts";
import type { Rect } from "./macos-geometry.ts";

export interface SckCapability {
  available: boolean;
  screenRecordingGranted: boolean;
  osVersion?: string;
  reason?: string;
}

export interface BackendResolution {
  backend: "screencapturekit" | "cdp";
  fallbackReason?: string;
}

export const MACOS_SCK_SWIFT = `@preconcurrency import AVFoundation
@preconcurrency import CoreGraphics
@preconcurrency import CoreMedia
import Foundation
@preconcurrency import ScreenCaptureKit

func osVersionString() -> String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\\(v.majorVersion).\\(v.minorVersion).\\(v.patchVersion)"
}

func runCheck() -> Never {
    let granted = CGPreflightScreenCaptureAccess()
    var available = false
    if #available(macOS 13.0, *) {
        available = true
    }
    let payload: [String: Any] = [
        "available": available,
        "screenRecordingGranted": granted,
        "osVersion": osVersionString(),
    ]
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
        fputs("\\(text)\\n", stdout)
        fflush(stdout)
    }
    exit(0)
}

struct CaptureArgs {
    var pid: Int32 = 0
    var outPath: String = ""
    var fps: Int = 30
    var crop: CGRect = .zero
    var width: Int = 1280
    var height: Int = 720
    var showCursor: Bool = true
    var appAudioPath: String? = nil
}

func parseArgs() -> CaptureArgs {
    var out = CaptureArgs()
    let argv = CommandLine.arguments
    var i = 1
    while i < argv.count {
        let k = argv[i]
        if k == "--check" { runCheck() }
        guard i + 1 < argv.count else { break }
        let v = argv[i + 1]
        switch k {
        case "--pid": out.pid = Int32(v) ?? 0
        case "--out": out.outPath = v
        case "--fps": out.fps = max(1, min(60, Int(v) ?? 30))
        case "--width": out.width = max(2, Int(v) ?? 1280)
        case "--height": out.height = max(2, Int(v) ?? 720)
        case "--cursor": out.showCursor = (v != "off" && v != "false" && v != "0")
        case "--app-audio": out.appAudioPath = v
        case "--crop":
            let parts = v.split(separator: ",").compactMap { Double($0) }
            if parts.count == 4 {
                out.crop = CGRect(x: parts[0], y: parts[1], width: max(1, parts[2]), height: max(1, parts[3]))
            }
        default: break
        }
        i += 2
    }
    return out
}

@available(macOS 13.0, *)
final class SckRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let args: CaptureArgs
    let videoQueue = DispatchQueue(label: "demo-rec.sck.video")
    let audioQueue = DispatchQueue(label: "demo-rec.sck.audio")
    let stateLock = NSLock()

    var stream: SCStream?
    var videoWriter: AVAssetWriter?
    var videoInput: AVAssetWriterInput?
    var audioWriter: AVAssetWriter?
    var audioInput: AVAssetWriterInput?

    var startedSession = false
    var audioStarted = false
    var stopping = false
    var frameCount = 0
    var fatalError: String?

    init(args: CaptureArgs) {
        self.args = args
        super.init()
    }

    func start() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "SckRecorder", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "macOS Screen Recording permission is not granted for this app",
            ])
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let candidates = content.windows.filter { win in
            win.owningApplication?.processID == args.pid &&
            win.windowLayer == 0 &&
            win.frame.width >= 200 &&
            win.frame.height >= 150
        }
        guard let target = candidates.max(by: { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) }) else {
            throw NSError(domain: "SckRecorder", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "no visible Chromium window found for pid \\(args.pid)",
            ])
        }

        let outUrl = URL(fileURLWithPath: args.outPath)
        try? FileManager.default.removeItem(at: outUrl)
        let vw = try AVAssetWriter(outputURL: outUrl, fileType: .mp4)
        let bitrate = max(4_000_000, args.width * args.height * 6)
        let vSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: args.width,
            AVVideoHeightKey: args.height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoExpectedSourceFrameRateKey: args.fps,
            ],
        ]
        let vi = AVAssetWriterInput(mediaType: .video, outputSettings: vSettings)
        vi.expectsMediaDataInRealTime = true
        guard vw.canAdd(vi) else {
            throw NSError(domain: "SckRecorder", code: 4, userInfo: [NSLocalizedDescriptionKey: "cannot add H.264 video writer input"])
        }
        vw.add(vi)
        self.videoWriter = vw
        self.videoInput = vi

        if let audioPath = args.appAudioPath, !audioPath.isEmpty {
            let aUrl = URL(fileURLWithPath: audioPath)
            try? FileManager.default.removeItem(at: aUrl)
            let aw = try AVAssetWriter(outputURL: aUrl, fileType: .wav)
            let aSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: 48000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false,
            ]
            let ai = AVAssetWriterInput(mediaType: .audio, outputSettings: aSettings)
            ai.expectsMediaDataInRealTime = true
            if aw.canAdd(ai) {
                aw.add(ai)
                self.audioWriter = aw
                self.audioInput = ai
            }
        }

        let filter = SCContentFilter(desktopIndependentWindow: target)
        let cfg = SCStreamConfiguration()
        if args.crop.width > 0 && args.crop.height > 0 {
            let maxW = max(1, target.frame.width - args.crop.origin.x)
            let maxH = max(1, target.frame.height - args.crop.origin.y)
            cfg.sourceRect = CGRect(
                x: max(0, min(target.frame.width - 1, args.crop.origin.x)),
                y: max(0, min(target.frame.height - 1, args.crop.origin.y)),
                width: min(args.crop.width, maxW),
                height: min(args.crop.height, maxH)
            )
        }
        cfg.width = args.width
        cfg.height = args.height
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(args.fps))
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = args.showCursor
        cfg.queueDepth = 6
        if self.audioWriter != nil {
            cfg.capturesAudio = true
            cfg.sampleRate = 48000
            cfg.channelCount = 1
            cfg.excludesCurrentProcessAudio = true
        }

        let stream = SCStream(filter: filter, configuration: cfg, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
        if self.audioWriter != nil {
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
        }
        self.stream = stream
        try await stream.startCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard CMSampleBufferIsValid(sampleBuffer) else { return }
        if type == .screen {
            guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
                  let statusRaw = attachments.first?[.status] as? Int,
                  let status = SCFrameStatus(rawValue: statusRaw),
                  status == .complete else { return }

            stateLock.lock()
            let isStopping = stopping
            let vw = videoWriter
            let vi = videoInput
            let alreadyStarted = startedSession
            stateLock.unlock()
            if isStopping { return }
            guard let vw = vw, let vi = vi else { return }

            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            if !alreadyStarted {
                if !vw.startWriting() {
                    stateLock.lock()
                    fatalError = vw.error?.localizedDescription ?? "failed to start video writer"
                    stateLock.unlock()
                    return
                }
                vw.startSession(atSourceTime: pts)
                let t0Ms = Int64(Date().timeIntervalSince1970 * 1000.0)
                stateLock.lock()
                startedSession = true
                stateLock.unlock()
                fputs("READY \\(t0Ms) \\(args.width) \\(args.height)\\n", stdout)
                fflush(stdout)
            }
            if vi.isReadyForMoreMediaData {
                if vi.append(sampleBuffer) {
                    stateLock.lock()
                    frameCount += 1
                    stateLock.unlock()
                }
            }
        } else if type == .audio {
            stateLock.lock()
            let isStopping = stopping
            let aw = audioWriter
            let ai = audioInput
            let aStarted = audioStarted
            stateLock.unlock()
            if isStopping { return }
            guard let aw = aw, let ai = ai else { return }
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            if !aStarted {
                if aw.startWriting() {
                    aw.startSession(atSourceTime: pts)
                    stateLock.lock()
                    audioStarted = true
                    stateLock.unlock()
                } else {
                    return
                }
            }
            if ai.isReadyForMoreMediaData {
                _ = ai.append(sampleBuffer)
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        stateLock.lock()
        let isStopping = stopping
        if !isStopping {
            fatalError = error.localizedDescription
        }
        stateLock.unlock()
        if !isStopping {
            fputs("ERROR \\(error.localizedDescription)\\n", stderr)
            fflush(stderr)
        }
    }

    func stop() async {
        stateLock.lock()
        if stopping {
            stateLock.unlock()
            return
        }
        stopping = true
        let s = stream
        let vw = videoWriter
        let vi = videoInput
        let aw = audioWriter
        let ai = audioInput
        let started = startedSession
        let aStarted = audioStarted
        stateLock.unlock()

        if let s = s {
            try? await s.stopCapture()
        }
        if started, let vw = vw, let vi = vi {
            vi.markAsFinished()
            await withCheckedContinuation { cont in
                vw.finishWriting { cont.resume() }
            }
        }
        if aStarted, let aw = aw, let ai = ai {
            ai.markAsFinished()
            await withCheckedContinuation { cont in
                aw.finishWriting { cont.resume() }
            }
        }
        stateLock.lock()
        let count = frameCount
        stateLock.unlock()
        let endMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        fputs("DONE \\(endMs) \\(count)\\n", stdout)
        fflush(stdout)
    }
}

let args = parseArgs()
guard args.pid > 0, !args.outPath.isEmpty else {
    fputs("usage: presenter-sck --check | --pid <pid> --out <raw.mp4> [--fps 30] [--crop x,y,w,h] [--width w] [--height h] [--cursor on|off] [--app-audio out.wav]\\n", stderr)
    exit(2)
}

guard #available(macOS 13.0, *) else {
    fputs("ScreenCaptureKit requires macOS 13.0 or newer\\n", stderr)
    exit(3)
}

let recorder = SckRecorder(args: args)
let stopOnce = DispatchSemaphore(value: 0)

let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
signal(SIGINT, SIG_IGN)
sigInt.setEventHandler { stopOnce.signal() }
sigInt.resume()

let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
signal(SIGTERM, SIG_IGN)
sigTerm.setEventHandler { stopOnce.signal() }
sigTerm.resume()

DispatchQueue.global().async {
    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "STOP" {
            stopOnce.signal()
            return
        }
    }
    stopOnce.signal()
}

Task {
    do {
        try await recorder.start()
        stopOnce.wait()
        await recorder.stop()
        exit(0)
    } catch {
        fputs("ERROR \\(error.localizedDescription)\\n", stderr)
        fflush(stderr)
        exit(1)
    }
}
dispatchMain()
`;

const SCK_SOURCE_HASH = crypto
  .createHash("sha256")
  .update(MACOS_SCK_SWIFT)
  .digest("hex")
  .slice(0, 12);

/** Compile (or reuse cached) macOS ScreenCaptureKit helper binary under `~/.cache/demo-recording/`. */
export function ensureMacOsSckBinary(cacheDir?: string): string {
  const compiler = swiftcPath();
  if (!compiler) throw new Error("macOS /usr/bin/swiftc is not available on this host");
  const dir = cacheDir ?? path.join(os.homedir(), ".cache", "demo-recording");
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, `presenter-sck-${SCK_SOURCE_HASH}`);
  if (fs.existsSync(binPath)) return binPath;

  const srcTmp = path.join(dir, `.presenter-sck-${process.pid}-${crypto.randomUUID()}.swift`);
  const binTmp = path.join(dir, `.presenter-sck-${process.pid}-${crypto.randomUUID()}.bin`);
  try {
    fs.writeFileSync(srcTmp, MACOS_SCK_SWIFT, "utf8");
    execFileSync(
      compiler,
      [
        "-O",
        "-framework",
        "ScreenCaptureKit",
        "-framework",
        "AVFoundation",
        "-framework",
        "CoreMedia",
        "-framework",
        "CoreGraphics",
        srcTmp,
        "-o",
        binTmp,
      ],
      { stdio: "pipe", timeout: 45_000 },
    );
    fs.chmodSync(binTmp, 0o755);
    try {
      fs.renameSync(binTmp, binPath);
    } catch {
      if (!fs.existsSync(binPath))
        throw new Error("failed to install compiled ScreenCaptureKit helper");
    }
    return binPath;
  } finally {
    fs.rmSync(srcTmp, { force: true });
    fs.rmSync(binTmp, { force: true });
  }
}

/** Non-intrusive probe of macOS ScreenCaptureKit availability & TCC Screen Recording permission. */
export function probeSckCapability(opts: { cacheDir?: string } = {}): SckCapability {
  if (process.platform !== "darwin") {
    return {
      available: false,
      screenRecordingGranted: false,
      reason: "ScreenCaptureKit is macOS-only (using Playwright CDP screencast).",
    };
  }
  if (!swiftcPath()) {
    return {
      available: false,
      screenRecordingGranted: false,
      reason: "/usr/bin/swiftc not found (install Xcode Command Line Tools).",
    };
  }
  try {
    const bin = ensureMacOsSckBinary(opts.cacheDir);
    const stdout = execFileSync(bin, ["--check"], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(stdout.trim()) as {
      available?: boolean;
      screenRecordingGranted?: boolean;
      osVersion?: string;
    };
    const available = parsed.available === true;
    const granted = parsed.screenRecordingGranted === true;
    return {
      available,
      screenRecordingGranted: granted,
      ...(parsed.osVersion ? { osVersion: parsed.osVersion } : {}),
      ...(!available
        ? { reason: "ScreenCaptureKit requires macOS 13.0 or newer." }
        : !granted
          ? {
              reason:
                "macOS Screen Recording permission not granted — enable your terminal in System Settings → Privacy & Security → Screen & System Audio Recording, then restart the terminal.",
            }
          : {}),
    };
  } catch (err) {
    return {
      available: false,
      screenRecordingGranted: false,
      reason: `ScreenCaptureKit probe failed: ${(err as Error).message}`,
    };
  }
}

/**
 * Pure backend resolution:
 * - `"cdp"` -> always CDP
 * - `"screencapturekit"` -> requires headed + PID + macOS SCK + granted TCC permission (fails fast with guidance!)
 * - `"auto"` -> chooses `"screencapturekit"` when ready, else falls back cleanly to `"cdp"` with a clear reason.
 */
export function resolvePresenterBackend(
  requested: PresenterCaptureBackend,
  opts: { headed: boolean; pid?: number; probe: SckCapability },
): BackendResolution {
  if (requested === "cdp") return { backend: "cdp" };

  let why: string | undefined;
  if (!opts.headed) {
    why = "presenter browser is headless (ScreenCaptureKit requires a visible OS window)";
  } else if (!opts.pid || opts.pid <= 0) {
    why = "could not determine Chromium OS process PID";
  } else if (!opts.probe.available) {
    why = opts.probe.reason ?? "ScreenCaptureKit is unavailable on this host";
  } else if (!opts.probe.screenRecordingGranted) {
    why =
      opts.probe.reason ??
      "macOS Screen Recording permission is not granted (System Settings → Privacy & Security → Screen & System Audio Recording)";
  }

  if (!why) {
    return { backend: "screencapturekit" };
  }
  if (requested === "screencapturekit") {
    throw new Error(`ScreenCaptureKit capture unavailable: ${why}`);
  }
  return { backend: "cdp", fallbackReason: why };
}

export interface StartSckCaptureOptions {
  pid: number;
  outFile: string;
  fps: number;
  crop: Rect;
  width: number;
  height: number;
  showCursor: boolean;
  appAudioFile?: string;
  cacheDir?: string;
  readyTimeoutMs?: number;
  spawnOverride?: (args: string[]) => ChildProcess;
}

export interface SckCaptureStartResult {
  t0: number;
  width: number;
  height: number;
}

export interface SckCaptureStopResult {
  endTs: number;
  frames: number;
  rawVideo: string;
  appAudioFile?: string;
}

/** Manages one live macOS ScreenCaptureKit capture child process. */
export class MacOsSckSession {
  private child: ChildProcess | undefined;
  private outFile = "";
  private appAudioFile: string | undefined;
  private stdoutBuf = "";
  private stderrBuf = "";
  private stopped = false;

  async start(opts: StartSckCaptureOptions): Promise<SckCaptureStartResult> {
    this.outFile = opts.outFile;
    this.appAudioFile = opts.appAudioFile;
    this.stopped = false;
    this.stdoutBuf = "";
    this.stderrBuf = "";

    const cliArgs = [
      "--pid",
      String(opts.pid),
      "--out",
      opts.outFile,
      "--fps",
      String(opts.fps),
      "--crop",
      `${Math.round(opts.crop.x)},${Math.round(opts.crop.y)},${Math.round(opts.crop.w)},${Math.round(opts.crop.h)}`,
      "--width",
      String(opts.width),
      "--height",
      String(opts.height),
      "--cursor",
      opts.showCursor ? "on" : "off",
      ...(opts.appAudioFile ? ["--app-audio", opts.appAudioFile] : []),
    ];

    const ch = opts.spawnOverride
      ? opts.spawnOverride(cliArgs)
      : spawn(ensureMacOsSckBinary(opts.cacheDir), cliArgs, {
          stdio: ["pipe", "pipe", "pipe"],
        });
    this.child = ch;

    const timeoutMs = opts.readyTimeoutMs ?? 8000;

    return new Promise<SckCaptureStartResult>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, res?: SckCaptureStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          void this.abort().finally(() => reject(err));
        } else if (res) {
          resolve(res);
        }
      };

      const timer = setTimeout(() => {
        done(
          new Error(
            `ScreenCaptureKit timed out waiting for first frame (${timeoutMs} ms)${this.stderrBuf.trim() ? `: ${this.stderrBuf.trim()}` : ""}`,
          ),
        );
      }, timeoutMs);

      ch.stderr?.on("data", (chunk: Buffer) => {
        this.stderrBuf = (this.stderrBuf + chunk.toString("utf8")).slice(-2000);
      });
      ch.stdout?.on("data", (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString("utf8");
        const m = /^READY (\d+) (\d+) (\d+)$/m.exec(this.stdoutBuf);
        if (m) {
          done(undefined, {
            t0: Number(m[1]),
            width: Number(m[2]),
            height: Number(m[3]),
          });
        }
      });
      ch.once("error", (err) => done(err));
      ch.once("exit", (code, sig) => {
        if (!settled) {
          done(
            new Error(
              `ScreenCaptureKit exited before first frame (code=${code}, sig=${sig})${this.stderrBuf.trim() ? `: ${this.stderrBuf.trim()}` : ""}`,
            ),
          );
        }
      });
    });
  }

  async stop(timeoutMs = 10_000): Promise<SckCaptureStopResult> {
    const ch = this.child;
    this.child = undefined;
    this.stopped = true;
    if (!ch) {
      throw new Error("ScreenCaptureKit session is not running");
    }

    await new Promise<void>((resolve) => {
      if (ch.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          ch.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, timeoutMs);
      ch.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        ch.stdin?.write("STOP\n");
        ch.stdin?.end();
      } catch {
        try {
          ch.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    });

    const m = /^DONE (\d+) (\d+)$/m.exec(this.stdoutBuf);
    const endTs = m ? Number(m[1]) : Date.now();
    const frames = m ? Number(m[2]) : 0;
    if (!fs.existsSync(this.outFile) || fs.statSync(this.outFile).size < 100) {
      throw new Error(
        `ScreenCaptureKit produced no valid video file${this.stderrBuf.trim() ? `: ${this.stderrBuf.trim()}` : ""}`,
      );
    }
    const appAudio =
      this.appAudioFile &&
      fs.existsSync(this.appAudioFile) &&
      fs.statSync(this.appAudioFile).size > 44
        ? this.appAudioFile
        : undefined;
    return {
      endTs,
      frames,
      rawVideo: this.outFile,
      ...(appAudio ? { appAudioFile: appAudio } : {}),
    };
  }

  async abort(): Promise<void> {
    if (this.stopped && !this.child) return;
    this.stopped = true;
    const ch = this.child;
    this.child = undefined;
    if (!ch || ch.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          ch.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      ch.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        ch.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
