/**
 * Native macOS ScreenCaptureKit Window Capture Helper (Item 36b PR 2 / Roadmap S8).
 *
 * Captures ONLY the managed Playwright Chromium window at native hardware H.264 30/60 fps
 * with clean viewport cropping (`SCStreamConfiguration.sourceRect`), toggleable real OS
 * cursor (`showsCursor`), optional browser/app audio (`capturesAudio`), and automatic
 * exclusion of the floating macOS HUD (`sharingType = .none`).
 *
 * Integrity guarantees:
 * - Matches the intended managed Chromium window by `--pid` + `--window-bounds` (and optional
 *   `--title`), rejecting ambiguous/unmatched windows instead of guessing the largest window.
 * - Emits `READY <t0EpochMs> <w> <h>` ONLY after the first video frame is successfully appended.
 * - Records intended stop timestamp on a monotonic clock and appends a retimed copy of the last
 *   captured frame (`AVAssetWriterInputPixelBufferAdaptor` + `endSession(atSourceTime:)`) so
 *   static/paused pages produce an MP4 matching the full take duration!
 * - Reports `DONE <endEpochMs> <frames> <durationMs> <appAudioOffsetMs>` ONLY after verifying
 *   writer status `.completed` and zero stream errors; exits non-zero on any failure.
 * - Strictly newline-delimited protocol parser, async stdin error listener, shared exit promise
 *   handling both exit codes and signals, and non-blocking async single-flight compile/probe.
 */

import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PresenterCaptureBackend } from "../config.ts";
import { swiftcPath } from "./hotkey-macos.ts";
import type { Rect } from "./macos-geometry.ts";

const execFileAsync = promisify(execFile);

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
@preconcurrency import CoreVideo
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
    var windowBounds: CGRect? = nil
    var titleHint: String? = nil
    var width: Int = 1280
    var height: Int = 720
    var showCursor: Bool = true
    var appAudioPath: String? = nil
}

func parseRectCsv(_ v: String) -> CGRect? {
    let parts = v.split(separator: ",").compactMap { Double($0) }
    guard parts.count == 4 else { return nil }
    return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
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
        case "--title": out.titleHint = v
        case "--crop":
            if let r = parseRectCsv(v) {
                out.crop = CGRect(x: max(0, r.origin.x), y: max(0, r.origin.y), width: max(1, r.width), height: max(1, r.height))
            }
        case "--window-bounds":
            out.windowBounds = parseRectCsv(v)
        default: break
        }
        i += 2
    }
    return out
}

func copyPixelBuffer(_ src: CVPixelBuffer) -> CVPixelBuffer? {
    let width = CVPixelBufferGetWidth(src)
    let height = CVPixelBufferGetHeight(src)
    let pixelFormat = CVPixelBufferGetPixelFormatType(src)
    let attrs: [String: Any] = [
        kCVPixelBufferIOSurfacePropertiesKey as String: [:],
    ]
    var dstOpt: CVPixelBuffer?
    guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, pixelFormat, attrs as CFDictionary, &dstOpt) == kCVReturnSuccess,
          let dst = dstOpt else { return nil }
    CVPixelBufferLockBaseAddress(src, .readOnly)
    CVPixelBufferLockBaseAddress(dst, [])
    defer {
        CVPixelBufferUnlockBaseAddress(dst, [])
        CVPixelBufferUnlockBaseAddress(src, .readOnly)
    }
    let srcBytes = CVPixelBufferGetBaseAddress(src)
    let dstBytes = CVPixelBufferGetBaseAddress(dst)
    guard let s = srcBytes, let d = dstBytes else { return nil }
    let srcStride = CVPixelBufferGetBytesPerRow(src)
    let dstStride = CVPixelBufferGetBytesPerRow(dst)
    let copyBytes = min(srcStride, dstStride)
    for row in 0..<height {
        memcpy(d.advanced(by: row * dstStride), s.advanced(by: row * srcStride), copyBytes)
    }
    return dst
}

func normalizeBrowserWindowTitle(_ raw: String) -> String {
    var t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let suffixes = [
        " - Google Chrome for Testing",
        " – Google Chrome for Testing",
        " — Google Chrome for Testing",
        " - Google Chrome",
        " – Google Chrome",
        " — Google Chrome",
        " - Chromium",
        " – Chromium",
        " — Chromium",
        " - Chrome",
        " – Chrome",
        " — Chrome",
    ]
    for s in suffixes {
        if t.lowercased().hasSuffix(s.lowercased()) {
            t = String(t.dropLast(s.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            break
        }
    }
    return t.lowercased()
}

func windowTitleMatchesHint(_ windowTitle: String?, hint: String) -> Bool {
    let h = hint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if h.isEmpty { return true }
    let wt = (windowTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if wt.isEmpty { return false }
    return normalizeBrowserWindowTitle(wt) == h
}

@available(macOS 13.0, *)
final class SckRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let args: CaptureArgs
    let stopSignal: DispatchSemaphore
    let videoQueue = DispatchQueue(label: "demo-rec.sck.video")
    let audioQueue = DispatchQueue(label: "demo-rec.sck.audio")
    let stateLock = NSLock()

    var stream: SCStream?
    var videoWriter: AVAssetWriter?
    var videoInput: AVAssetWriterInput?
    var pixelAdaptor: AVAssetWriterInputPixelBufferAdaptor?
    var audioWriter: AVAssetWriter?
    var audioInput: AVAssetWriterInput?

    var videoWriterInitialized = false
    var startedSession = false
    var audioWriterInitialized = false
    var audioStarted = false
    var stopping = false
    var frameCount = 0
    var firstVideoPts: CMTime?
    var lastVideoPts: CMTime?
    var firstAudioPts: CMTime?
    var t0EpochMs: Int64 = 0
    var t0UptimeSec: TimeInterval = 0
    var lastPixelBuffer: CVPixelBuffer?
    var fatalError: String?

    init(args: CaptureArgs, stopSignal: DispatchSemaphore) {
        self.args = args
        self.stopSignal = stopSignal
        super.init()
    }

    func failCapture(_ message: String) {
        stateLock.lock()
        let first = (fatalError == nil)
        if first { fatalError = message }
        stateLock.unlock()
        if first {
            fputs("ERROR \\(message)\\n", stderr)
            fflush(stderr)
            stopSignal.signal()
        }
    }

    func selectTargetWindow(from windows: [SCWindow]) throws -> SCWindow {
        let samePid = windows.filter { win in
            win.owningApplication?.processID == args.pid &&
            win.windowLayer == 0 &&
            win.frame.width >= 200 &&
            win.frame.height >= 150
        }
        guard !samePid.isEmpty else {
            throw NSError(domain: "SckRecorder", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "no visible Chromium window found for pid \\(args.pid)",
            ])
        }
        if let expected = args.windowBounds {
            let tol: CGFloat = 12.0
            var matched = samePid.filter { w in
                abs(w.frame.origin.x - expected.origin.x) <= tol &&
                abs(w.frame.origin.y - expected.origin.y) <= tol &&
                abs(w.frame.width - expected.width) <= tol &&
                abs(w.frame.height - expected.height) <= tol
            }
            // Reject any candidate whose non-empty window title contradicts the exact normalized page title
            // (prevents capturing a same-bounds sibling window such as "Private Dashboard — Chromium" when "Dashboard" is minimized!).
            if let hint = args.titleHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
                matched = matched.filter { w in windowTitleMatchesHint(w.title, hint: hint) }
            }
            if matched.count == 1, let only = matched.first {
                return only
            }
            if matched.count > 1 {
                throw NSError(domain: "SckRecorder", code: 5, userInfo: [
                    NSLocalizedDescriptionKey: "ambiguous Chromium windows matching bounds (\\(matched.count) candidates)",
                ])
            }
            throw NSError(domain: "SckRecorder", code: 6, userInfo: [
                NSLocalizedDescriptionKey: "no Chromium window matched managed page bounds/title \\(expected)",
            ])
        }
        var filtered = samePid
        if let hint = args.titleHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
            filtered = filtered.filter { w in windowTitleMatchesHint(w.title, hint: hint) }
        }
        if filtered.count == 1, let only = filtered.first {
            return only
        }
        throw NSError(domain: "SckRecorder", code: 5, userInfo: [
            NSLocalizedDescriptionKey: "multiple or unmatched Chromium windows (\\(filtered.count) of \\(samePid.count)) for pid \\(args.pid)",
        ])
    }

    func start() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "SckRecorder", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "macOS Screen Recording permission is not granted for this app",
            ])
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let target = try selectTargetWindow(from: content.windows)

        // Validate crop fits strictly inside actual SCWindow frame (ZERO silent clamping!).
        if args.crop.width > 0 && args.crop.height > 0 {
            if args.crop.origin.x < 0 ||
               args.crop.origin.y < 0 ||
               args.crop.maxX > target.frame.width ||
               args.crop.maxY > target.frame.height {
                throw NSError(domain: "SckRecorder", code: 7, userInfo: [
                    NSLocalizedDescriptionKey: "viewport crop \\(args.crop) exceeds Chromium window frame \\(target.frame)",
                ])
            }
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
        let pbAttrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: args.width,
            kCVPixelBufferHeightKey as String: args.height,
        ]
        self.pixelAdaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: vi,
            sourcePixelBufferAttributes: pbAttrs
        )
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
            guard aw.canAdd(ai) else {
                throw NSError(domain: "SckRecorder", code: 8, userInfo: [
                    NSLocalizedDescriptionKey: "cannot add app-audio PCM writer input",
                ])
            }
            aw.add(ai)
            self.audioWriter = aw
            self.audioInput = ai
        }

        let filter = SCContentFilter(desktopIndependentWindow: target)
        let cfg = SCStreamConfiguration()
        if args.crop.width > 0 && args.crop.height > 0 {
            cfg.sourceRect = args.crop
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
            guard let imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

            stateLock.lock()
            let isStopping = stopping || fatalError != nil
            let vw = videoWriter
            let vi = videoInput
            let adaptor = pixelAdaptor
            let writerInit = videoWriterInitialized
            stateLock.unlock()
            if isStopping { return }
            guard let vw = vw, let vi = vi, let adaptor = adaptor else { return }

            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            if !writerInit {
                guard vw.startWriting() else {
                    failCapture(vw.error?.localizedDescription ?? "failed to start H.264 video writer")
                    return
                }
                vw.startSession(atSourceTime: pts)
                stateLock.lock()
                videoWriterInitialized = true
                stateLock.unlock()
            }
            if vw.status == .failed {
                failCapture(vw.error?.localizedDescription ?? "H.264 video writer entered failed state")
                return
            }
            guard vi.isReadyForMoreMediaData else { return }
            guard adaptor.append(imgBuf, withPresentationTime: pts) else {
                failCapture(vw.error?.localizedDescription ?? "H.264 video append failed")
                return
            }
            guard let copy = copyPixelBuffer(imgBuf) else {
                failCapture("failed to retain copy of captured video frame")
                return
            }
            let nowEpoch = Int64(Date().timeIntervalSince1970 * 1000.0)
            let nowUp = ProcessInfo.processInfo.systemUptime
            var emitReady = false
            stateLock.lock()
            if !startedSession {
                startedSession = true
                firstVideoPts = pts
                t0EpochMs = nowEpoch
                t0UptimeSec = nowUp
                emitReady = true
            }
            lastVideoPts = pts
            lastPixelBuffer = copy
            frameCount += 1
            stateLock.unlock()
            if emitReady {
                fputs("READY \\(nowEpoch) \\(args.width) \\(args.height)\\n", stdout)
                fflush(stdout)
            }
        } else if type == .audio {
            stateLock.lock()
            let isStopping = stopping || fatalError != nil
            let aw = audioWriter
            let ai = audioInput
            let aInit = audioWriterInitialized
            let aStarted = audioStarted
            stateLock.unlock()
            if isStopping { return }
            guard let aw = aw, let ai = ai else { return }
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            if !aInit {
                guard aw.startWriting() else {
                    failCapture(aw.error?.localizedDescription ?? "failed to start app-audio WAV writer")
                    return
                }
                aw.startSession(atSourceTime: pts)
                stateLock.lock()
                audioWriterInitialized = true
                stateLock.unlock()
            }
            if aw.status == .failed {
                failCapture(aw.error?.localizedDescription ?? "app-audio WAV writer entered failed state")
                return
            }
            guard ai.isReadyForMoreMediaData else { return }
            guard ai.append(sampleBuffer) else {
                failCapture(aw.error?.localizedDescription ?? "app-audio WAV append failed")
                return
            }
            if !aStarted {
                stateLock.lock()
                if !audioStarted {
                    audioStarted = true
                    firstAudioPts = pts
                }
                stateLock.unlock()
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        stateLock.lock()
        let isStopping = stopping
        stateLock.unlock()
        if !isStopping {
            failCapture(error.localizedDescription)
        }
    }

    func stop() async -> Bool {
        // Capture intended stop time on monotonic clock BEFORE writer finalization!
        let stopUptime = ProcessInfo.processInfo.systemUptime
        stateLock.lock()
        if stopping {
            stateLock.unlock()
            return false
        }
        stopping = true
        let s = stream
        stateLock.unlock()

        if let s = s {
            try? await s.stopCapture()
        }
        // Drain pending video & audio callbacks so no concurrent append races with finalization.
        await withCheckedContinuation { cont in
            videoQueue.async { cont.resume() }
        }
        await withCheckedContinuation { cont in
            audioQueue.async { cont.resume() }
        }

        stateLock.lock()
        let errMsg = fatalError
        let vw = videoWriter
        let vi = videoInput
        let adaptor = pixelAdaptor
        let aw = audioWriter
        let ai = audioInput
        let started = startedSession
        let aStarted = audioStarted
        let fPts = firstVideoPts
        let lPts = lastVideoPts
        let faPts = firstAudioPts
        let lastBuf = lastPixelBuffer
        let t0Epoch = t0EpochMs
        let t0Up = t0UptimeSec
        var count = frameCount
        stateLock.unlock()

        if errMsg != nil || !started || count == 0 {
            if let vw = vw, vw.status == .writing { vw.cancelWriting() }
            if let aw = aw, aw.status == .writing { aw.cancelWriting() }
            if errMsg == nil {
                fputs("ERROR capture produced 0 frames\\n", stderr)
                fflush(stderr)
            }
            return false
        }

        // Extend static/paused tail: append a retimed copy of the last captured frame at the intended stop PTS
        // AND call endSession(atSourceTime:) so AVAssetWriter produces an MP4 matching full take duration!
        let elapsedSec = max(0.05, stopUptime - t0Up)
        var finalDurationMs = Int64(round(elapsedSec * 1000.0))
        if let vw = vw, let vi = vi, let adaptor = adaptor, let fPts = fPts {
            let intendedEndPts = CMTimeAdd(fPts, CMTime(seconds: elapsedSec, preferredTimescale: 600))
            if let lPts = lPts, CMTimeCompare(intendedEndPts, lPts) > 0 {
                guard let lastBuf = lastBuf else {
                    vw.cancelWriting()
                    fputs("ERROR missing retained tail frame for static capture extension\\n", stderr)
                    fflush(stderr)
                    return false
                }
                var tries = 0
                while !vi.isReadyForMoreMediaData && tries < 30 {
                    if vw.status == .failed {
                        fputs("ERROR H.264 writer failed before tail frame: \\(vw.error?.localizedDescription ?? "unknown")\\n", stderr)
                        fflush(stderr)
                        return false
                    }
                    try? await Task.sleep(nanoseconds: 10_000_000)
                    tries += 1
                }
                guard vi.isReadyForMoreMediaData && adaptor.append(lastBuf, withPresentationTime: intendedEndPts) else {
                    vw.cancelWriting()
                    fputs("ERROR failed to append static tail frame: \\(vw.error?.localizedDescription ?? "not ready")\\n", stderr)
                    fflush(stderr)
                    return false
                }
                count += 1
            }
            let sessionEndPts = CMTimeAdd(intendedEndPts, CMTime(value: 1, timescale: CMTimeScale(args.fps)))
            vw.endSession(atSourceTime: sessionEndPts)
            vi.markAsFinished()
            await withCheckedContinuation { cont in
                vw.finishWriting { cont.resume() }
            }
            if vw.status != .completed {
                fputs("ERROR H.264 writer failed: \\(vw.error?.localizedDescription ?? "unknown")\\n", stderr)
                fflush(stderr)
                return false
            }
            finalDurationMs = max(50, Int64(round(CMTimeGetSeconds(CMTimeSubtract(sessionEndPts, fPts)) * 1000.0)))
        }

        if aStarted, let aw = aw, let ai = ai {
            ai.markAsFinished()
            await withCheckedContinuation { cont in
                aw.finishWriting { cont.resume() }
            }
            if aw.status != .completed {
                fputs("ERROR app-audio WAV writer failed: \\(aw.error?.localizedDescription ?? "unknown")\\n", stderr)
                fflush(stderr)
                return false
            }
        }

        var appAudioOffsetMs: Int64 = 0
        if let fPts = fPts, let faPts = faPts {
            appAudioOffsetMs = Int64(round((CMTimeGetSeconds(faPts) - CMTimeGetSeconds(fPts)) * 1000.0))
        }
        let endEpochMs = t0Epoch + finalDurationMs
        fputs("DONE \\(endEpochMs) \\(count) \\(finalDurationMs) \\(appAudioOffsetMs)\\n", stdout)
        fflush(stdout)
        return true
    }
}

let args = parseArgs()
guard args.pid > 0, !args.outPath.isEmpty else {
    fputs("usage: presenter-sck --check | --pid <pid> --out <raw.mp4> [--fps 30] [--crop x,y,w,h] [--window-bounds x,y,w,h] [--title t] [--width w] [--height h] [--cursor on|off] [--app-audio out.wav]\\n", stderr)
    exit(2)
}

guard #available(macOS 13.0, *) else {
    fputs("ScreenCaptureKit requires macOS 13.0 or newer\\n", stderr)
    exit(3)
}

let stopOnce = DispatchSemaphore(value: 0)
let recorder = SckRecorder(args: args, stopSignal: stopOnce)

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
        let ok = await recorder.stop()
        exit(ok ? 0 : 1)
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

const SCK_FRAMEWORKS = [
  "-O",
  "-framework",
  "ScreenCaptureKit",
  "-framework",
  "AVFoundation",
  "-framework",
  "CoreMedia",
  "-framework",
  "CoreGraphics",
  "-framework",
  "CoreVideo",
];

/** Synchronous compile/cache helper (for CLI / tests). */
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
    execFileSync(compiler, [...SCK_FRAMEWORKS, srcTmp, "-o", binTmp], {
      stdio: "pipe",
      timeout: 45_000,
    });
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

const sckCompileFlight = new Map<string, Promise<string>>();

/** Non-blocking single-flight compile/cache helper so server routes never block the event loop. */
export async function ensureMacOsSckBinaryAsync(cacheDir?: string): Promise<string> {
  const compiler = swiftcPath();
  if (!compiler) throw new Error("macOS /usr/bin/swiftc is not available on this host");
  const dir = cacheDir ?? path.join(os.homedir(), ".cache", "demo-recording");
  const binPath = path.join(dir, `presenter-sck-${SCK_SOURCE_HASH}`);
  if (fs.existsSync(binPath)) return binPath;

  const existing = sckCompileFlight.get(binPath);
  if (existing) return existing;

  const task = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const srcTmp = path.join(dir, `.presenter-sck-${process.pid}-${crypto.randomUUID()}.swift`);
    const binTmp = path.join(dir, `.presenter-sck-${process.pid}-${crypto.randomUUID()}.bin`);
    try {
      await fs.promises.writeFile(srcTmp, MACOS_SCK_SWIFT, "utf8");
      await execFileAsync(compiler, [...SCK_FRAMEWORKS, srcTmp, "-o", binTmp], {
        timeout: 45_000,
      });
      await fs.promises.chmod(binTmp, 0o755);
      try {
        await fs.promises.rename(binTmp, binPath);
      } catch {
        if (!fs.existsSync(binPath))
          throw new Error("failed to install compiled ScreenCaptureKit helper");
      }
      return binPath;
    } finally {
      fs.rmSync(srcTmp, { force: true });
      fs.rmSync(binTmp, { force: true });
      sckCompileFlight.delete(binPath);
    }
  })();
  sckCompileFlight.set(binPath, task);
  return task;
}

function parseCheckOutput(stdout: string): SckCapability {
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
}

/** Synchronous non-intrusive TCC preflight probe (for CLI / tests). */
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
    return parseCheckOutput(stdout);
  } catch (err) {
    return {
      available: false,
      screenRecordingGranted: false,
      reason: `ScreenCaptureKit probe failed: ${(err as Error).message}`,
    };
  }
}

let probeFlight: Promise<SckCapability> | undefined;

/** Asynchronous non-blocking single-flight probe for panel routes & recorder startup. */
export async function probeSckCapabilityAsync(
  opts: { cacheDir?: string } = {},
): Promise<SckCapability> {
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
  if (probeFlight && !opts.cacheDir) return probeFlight;
  const runProbe = (async (): Promise<SckCapability> => {
    try {
      const bin = await ensureMacOsSckBinaryAsync(opts.cacheDir);
      const { stdout } = await execFileAsync(bin, ["--check"], {
        encoding: "utf8",
        timeout: 8000,
      });
      return parseCheckOutput(stdout);
    } catch (err) {
      return {
        available: false,
        screenRecordingGranted: false,
        reason: `ScreenCaptureKit probe failed: ${(err as Error).message}`,
      };
    }
  })();
  if (!opts.cacheDir) {
    probeFlight = runProbe;
    void runProbe.finally(() => {
      if (probeFlight === runProbe) probeFlight = undefined;
    });
  }
  return runProbe;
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
  /** Expected outer Chromium OS window bounds in Quartz points (matches exact SCWindow). */
  windowBounds?: Rect;
  /** Optional page title hint used to disambiguate identical-bounds windows. */
  titleHint?: string;
  width: number;
  height: number;
  showCursor: boolean;
  appAudioFile?: string;
  cacheDir?: string;
  readyTimeoutMs?: number;
  /** Callback fired if the ScreenCaptureKit process exits unexpectedly AFTER READY. */
  onUnexpectedExit?: (reason: string) => void;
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
  durationMs: number;
  appAudioOffsetMs: number;
  rawVideo: string;
  appAudioFile?: string;
}

/** Pure helper mirroring the Swift helper's exact Chromium window title verification. */
export function windowTitleMatchesHint(
  windowTitle: string | undefined,
  titleHint: string,
): boolean {
  const hint = titleHint.trim().toLowerCase();
  if (!hint) return true;
  let wt = (windowTitle ?? "").trim();
  if (!wt) return false;
  const suffixes = [
    " - Google Chrome for Testing",
    " – Google Chrome for Testing",
    " — Google Chrome for Testing",
    " - Google Chrome",
    " – Google Chrome",
    " — Google Chrome",
    " - Chromium",
    " – Chromium",
    " — Chromium",
    " - Chrome",
    " – Chrome",
    " — Chrome",
  ];
  const lower = wt.toLowerCase();
  for (const s of suffixes) {
    if (lower.endsWith(s.toLowerCase())) {
      wt = wt.slice(0, wt.length - s.length).trim();
      break;
    }
  }
  return wt.toLowerCase() === hint;
}

/** Pure helper: parse a complete newline-terminated `READY` protocol line. */
export function parseSckReadyLine(line: string): SckCaptureStartResult | undefined {
  const m = /^READY (\d+) (\d+) (\d+)$/.exec(line.trim());
  if (!m) return undefined;
  const t0 = Number(m[1]);
  const width = Number(m[2]);
  const height = Number(m[3]);
  if (
    !Number.isFinite(t0) ||
    t0 <= 0 ||
    !Number.isFinite(width) ||
    width < 2 ||
    !Number.isFinite(height) ||
    height < 2
  ) {
    return undefined;
  }
  return { t0, width, height };
}

/** Pure helper: parse a complete newline-terminated 4-field `DONE` protocol line. */
export function parseSckDoneLine(
  line: string,
): { endTs: number; frames: number; durationMs: number; appAudioOffsetMs: number } | undefined {
  const m = /^DONE (\d+) (\d+) (\d+) (-?\d+)$/.exec(line.trim());
  if (!m) return undefined;
  const endTs = Number(m[1]);
  const frames = Number(m[2]);
  const durationMs = Number(m[3]);
  const appAudioOffsetMs = Number(m[4]);
  if (
    !Number.isFinite(endTs) ||
    endTs <= 0 ||
    !Number.isFinite(frames) ||
    frames < 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !Number.isFinite(appAudioOffsetMs)
  ) {
    return undefined;
  }
  return { endTs, frames, durationMs, appAudioOffsetMs };
}

/** Manages one live macOS ScreenCaptureKit capture child process. */
export class MacOsSckSession {
  private child: ChildProcess | undefined;
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  private stdoutClosed: Promise<void> | undefined;
  private outFile = "";
  private appAudioFile: string | undefined;
  private t0 = 0;
  private lineBuf = "";
  private doneLine: ReturnType<typeof parseSckDoneLine> | undefined;
  private stderrBuf = "";
  private stopping = false;
  private prematureError: string | undefined;

  async start(opts: StartSckCaptureOptions): Promise<SckCaptureStartResult> {
    this.outFile = opts.outFile;
    this.appAudioFile = opts.appAudioFile;
    this.stopping = false;
    this.lineBuf = "";
    this.doneLine = undefined;
    this.stderrBuf = "";
    this.prematureError = undefined;

    const cliArgs = [
      "--pid",
      String(opts.pid),
      "--out",
      opts.outFile,
      "--fps",
      String(opts.fps),
      "--crop",
      `${Math.round(opts.crop.x)},${Math.round(opts.crop.y)},${Math.round(opts.crop.w)},${Math.round(opts.crop.h)}`,
      ...(opts.windowBounds
        ? [
            "--window-bounds",
            `${Math.round(opts.windowBounds.x)},${Math.round(opts.windowBounds.y)},${Math.round(opts.windowBounds.w)},${Math.round(opts.windowBounds.h)}`,
          ]
        : []),
      ...(opts.titleHint?.trim() ? ["--title", opts.titleHint.trim()] : []),
      "--width",
      String(opts.width),
      "--height",
      String(opts.height),
      "--cursor",
      opts.showCursor ? "on" : "off",
      ...(opts.appAudioFile ? ["--app-audio", opts.appAudioFile] : []),
    ];

    const binPath = opts.spawnOverride ? "" : await ensureMacOsSckBinaryAsync(opts.cacheDir);
    const ch = opts.spawnOverride
      ? opts.spawnOverride(cliArgs)
      : spawn(binPath, cliArgs, { stdio: ["pipe", "pipe", "pipe"] });
    // Guard async EPIPE stream errors on writable stdin.
    ch.stdin?.on("error", () => {});
    this.child = ch;

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        if (ch.exitCode !== null || ch.signalCode !== null) {
          resolve({ code: ch.exitCode, signal: ch.signalCode });
        } else {
          ch.once("exit", (code, signal) => resolve({ code, signal }));
        }
      },
    );
    this.exitPromise = exitPromise;

    this.stdoutClosed = new Promise<void>((resolve) => {
      if (!ch.stdout || ch.stdout.readableEnded) resolve();
      else ch.stdout.once("end", () => resolve());
    });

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
          this.t0 = res.t0;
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
      // Strictly newline-delimited protocol parser (retains partial trailing lines until `\n`).
      ch.stdout?.on("data", (chunk: Buffer) => {
        this.lineBuf += chunk.toString("utf8");
        const lines = this.lineBuf.split("\n");
        this.lineBuf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!settled) {
            const ready = parseSckReadyLine(raw);
            if (ready) {
              done(undefined, ready);
              continue;
            }
          }
          const doneParsed = parseSckDoneLine(raw);
          if (doneParsed) {
            this.doneLine = doneParsed;
          }
        }
      });
      ch.once("error", (err) => done(err));
      void exitPromise.then(({ code, signal }) => {
        const tail = this.stderrBuf.trim();
        const reason = `ScreenCaptureKit exited (code=${code}, sig=${signal})${tail ? `: ${tail}` : ""}`;
        if (!settled) {
          done(new Error(`ScreenCaptureKit exited before first frame: ${reason}`));
          return;
        }
        if (!this.stopping) {
          this.prematureError = reason;
          opts.onUnexpectedExit?.(reason);
        }
      });
    });
  }

  async stop(timeoutMs = 10_000): Promise<SckCaptureStopResult> {
    const ch = this.child;
    const exitP = this.exitPromise;
    const stdoutDone = this.stdoutClosed;
    this.child = undefined;
    this.exitPromise = undefined;
    this.stdoutClosed = undefined;
    this.stopping = true;

    if (!ch || !exitP) {
      throw new Error("ScreenCaptureKit session is not running");
    }
    if (this.prematureError) {
      throw new Error(
        `ScreenCaptureKit stopped unexpectedly mid-recording: ${this.prematureError}`,
      );
    }

    let timedOut = false;
    const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            ch.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve({ code: ch.exitCode, signal: "SIGKILL" });
        }, timeoutMs);
        void exitP.then((info) => {
          clearTimeout(timer);
          resolve(info);
        });
        if (ch.exitCode === null && ch.signalCode === null) {
          try {
            if (ch.stdin?.writable && !ch.stdin.destroyed) {
              ch.stdin.write("STOP\n");
              ch.stdin.end();
            } else {
              ch.kill("SIGTERM");
            }
          } catch {
            try {
              ch.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }
      },
    );

    // Wait briefly for stdout buffer flush (strictly newline-terminated DONE only — never parse truncated trailing buffers).
    if (stdoutDone) {
      await Promise.race([stdoutDone, new Promise<void>((r) => setTimeout(r, 300))]);
    }

    const tail = this.stderrBuf.trim();
    if (timedOut) {
      throw new Error(
        `ScreenCaptureKit timed out finalizing video (${timeoutMs} ms)${tail ? `: ${tail}` : ""}`,
      );
    }
    if (exitInfo.code !== 0 || exitInfo.signal !== null) {
      throw new Error(
        `ScreenCaptureKit failed during finalization (code=${exitInfo.code}, sig=${exitInfo.signal})${tail ? `: ${tail}` : ""}`,
      );
    }
    if (!this.doneLine) {
      throw new Error(
        `ScreenCaptureKit exited without DONE confirmation${tail ? `: ${tail}` : ""}`,
      );
    }
    if (this.doneLine.frames <= 0) {
      throw new Error(`ScreenCaptureKit captured 0 frames${tail ? `: ${tail}` : ""}`);
    }
    if (!fs.existsSync(this.outFile) || fs.statSync(this.outFile).size < 100) {
      throw new Error(`ScreenCaptureKit produced no valid video file${tail ? `: ${tail}` : ""}`);
    }

    const appAudio =
      this.appAudioFile &&
      fs.existsSync(this.appAudioFile) &&
      fs.statSync(this.appAudioFile).size > 44
        ? this.appAudioFile
        : undefined;
    const durationMs = this.doneLine.durationMs ?? Math.max(200, this.doneLine.endTs - this.t0);
    return {
      endTs: this.doneLine.endTs,
      frames: this.doneLine.frames,
      durationMs,
      appAudioOffsetMs: this.doneLine.appAudioOffsetMs,
      rawVideo: this.outFile,
      ...(appAudio ? { appAudioFile: appAudio } : {}),
    };
  }

  async abort(): Promise<void> {
    if (this.stopping && !this.child) return;
    this.stopping = true;
    const ch = this.child;
    const exitP = this.exitPromise;
    this.child = undefined;
    this.exitPromise = undefined;
    this.stdoutClosed = undefined;
    if (!ch || ch.exitCode !== null || ch.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          ch.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      void (exitP ?? new Promise<void>((r) => ch.once("exit", () => r()))).finally(() => {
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
