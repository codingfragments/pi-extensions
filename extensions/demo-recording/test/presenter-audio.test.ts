import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import {
  PresenterAudioReceiver,
  buildMicFilterChain,
  effectiveAudioOffsetMs,
  extForMime,
  sliceSceneAudio,
} from "../src/presenter/audio.ts";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

test("extForMime maps common MediaRecorder MIME strings", () => {
  assert.equal(extForMime("audio/webm;codecs=opus"), ".webm");
  assert.equal(extForMime("audio/ogg;codecs=opus"), ".ogg");
  assert.equal(extForMime("audio/mp4"), ".mp4");
  assert.equal(extForMime("audio/wav"), ".wav");
  assert.equal(extForMime(undefined), ".webm");
});

test("buildMicFilterChain handles positive/negative clock offset and normalization", () => {
  assert.deepEqual(buildMicFilterChain({ offsetMs: 250, normalize: true, maxDurationSec: 5 }), [
    "adelay=250:all=1",
    "highpass=f=80",
    "loudnorm=I=-16:TP=-1.5:LRA=11",
    "apad=whole_dur=5.000",
    "atrim=0:5.000",
    "asetpts=PTS-STARTPTS",
  ]);
  assert.deepEqual(buildMicFilterChain({ offsetMs: -120, normalize: false }), [
    "atrim=start=0.120",
    "asetpts=PTS-STARTPTS",
  ]);
  // Small offsets within +-15ms are ignored
  assert.deepEqual(buildMicFilterChain({ offsetMs: 10, normalize: false }), []);
});

test(
  "PresenterAudioReceiver enforces strict chunk ordering and finalizes normalized WAV + scene slices",
  { skip: !hasFfmpeg && "needs ffmpeg" },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-audio-"));
    try {
      // Generate a 2-second 440Hz synthetic WAV as test mic input
      const srcWav = path.join(dir, "input.wav");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        srcWav,
      ]);
      const rawBuf = fs.readFileSync(srcWav);
      const mid = Math.floor(rawBuf.length / 2);

      const takeDir = path.join(dir, "take-001");
      fs.mkdirSync(takeDir, { recursive: true });
      const rx = new PresenterAudioReceiver(takeDir);

      // Out-of-order rejected
      assert.throws(
        () => rx.appendChunk({ seq: 1, dataBase64: rawBuf.subarray(0, 64).toString("base64") }),
        /out-of-order/,
      );

      const ack0 = rx.appendChunk({
        seq: 0,
        dataBase64: rawBuf.subarray(0, mid).toString("base64"),
        mimeType: "audio/wav",
        startedAtMs: 10_100,
      });
      assert.equal(ack0.seq, 0);
      assert.equal(ack0.chunks, 1);

      const ack1 = rx.appendChunk({
        seq: 1,
        dataBase64: rawBuf.subarray(mid).toString("base64"),
        mimeType: "audio/wav",
      });
      assert.equal(ack1.seq, 1);
      assert.equal(ack1.totalBytes, rawBuf.length);

      const fin = await rx.finalize({
        takeT0: 10_000,
        durationMs: 2500,
        normalize: true,
      });
      assert.equal(fin.hasAudio, true);
      assert.equal(fin.offsetMs, 100);
      assert.ok(fs.existsSync(fin.file));
      assert.ok(fin.durationSec >= 2.3 && fin.durationSec <= 2.7, `got ${fin.durationSec}`);
      // Raw upload dir cleaned up
      assert.equal(fs.existsSync(path.join(takeDir, "audio-raw")), false);

      // Slice per-scene 0-based WAV
      const s1 = path.join(takeDir, "scenes", "01-intro.wav");
      const s1Dur = await sliceSceneAudio(fin.file, s1, 500, 1800);
      assert.ok(fs.existsSync(s1));
      assert.ok(s1Dur >= 1.2 && s1Dur <= 1.4, `got ${s1Dur}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("effectiveAudioOffsetMs ignores <=15ms skew and clamps to +-30s", () => {
  assert.equal(effectiveAudioOffsetMs(12), 0);
  assert.equal(effectiveAudioOffsetMs(-15), 0);
  assert.equal(effectiveAudioOffsetMs(250), 250);
  assert.equal(effectiveAudioOffsetMs(90_000), 30_000);
  assert.equal(effectiveAudioOffsetMs(-90_000), -30_000);
});

test("PresenterAudioReceiver rejects malformed base64 and arbitrary comma prefixes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-audio-b64-"));
  try {
    const rx = new PresenterAudioReceiver(dir);
    assert.throws(
      () => rx.appendChunk({ seq: 0, dataBase64: "not!valid@base64" }),
      /not valid base64/,
    );
    assert.throws(() => rx.appendChunk({ seq: 0, dataBase64: "abc" }), /not valid base64/);
    assert.throws(
      () => rx.appendChunk({ seq: 0, dataBase64: "data:text/plain;base64,AAAA" }),
      /invalid audio data URL/,
    );
    assert.throws(() => rx.appendChunk({ seq: 0, dataBase64: "prefix,AAAA" }), /not valid base64/);
    // Valid audio data URL succeeds and does NOT consume seq 0 on earlier errors
    const ack = rx.appendChunk({ seq: 0, dataBase64: "data:audio/webm;codecs=opus;base64,AAAA" });
    assert.equal(ack.seq, 0);
    assert.equal(ack.bytes, 3);
    // Identical immediately-preceding retry (lost ack) is idempotent without duplicating bytes!
    const retryAck = rx.appendChunk({ seq: 0, dataBase64: "AAAA" });
    assert.deepEqual(retryAck, ack);
    assert.equal(rx.bytesReceived, 3);
    // Conflicting duplicate for seq 0 is rejected
    assert.throws(() => rx.appendChunk({ seq: 0, dataBase64: "BBBB" }), /conflicting duplicate/);
    // Subsequent seq 1 still uploads cleanly after an idempotent retry!
    const ack1 = rx.appendChunk({ seq: 1, dataBase64: "BBBB" });
    assert.equal(ack1.seq, 1);
    assert.equal(ack1.totalBytes, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "PresenterAudioReceiver writes silence fallback when recorded without microphone chunks",
  { skip: !hasFfmpeg && "needs ffmpeg" },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-audio-silent-"));
    try {
      const rx = new PresenterAudioReceiver(dir);
      const fin = await rx.finalize({ takeT0: 1000, durationMs: 1200, normalize: true });
      assert.equal(fin.hasAudio, false);
      assert.ok(fs.existsSync(fin.file));
      assert.ok(fin.durationSec >= 1.0 && fin.durationSec <= 1.4, `got ${fin.durationSec}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
