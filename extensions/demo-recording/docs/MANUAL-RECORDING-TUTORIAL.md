# Manual Recording Tutorial: Live Voice, Clean Overlays & Full Pipeline

This guide walks through recording a **manual or hybrid walkthrough** from any Storyboard using the **Live Presenter Companion** — capturing your live voice and clean app screen (with floating guide overlays visible to you but **invisible** to the recording), trimming stumbles, and still getting the full **Annotations**, **PII Redactions**, **Branded Render**, **Interactive HTML**, and **QA** pipeline.

> Want the basics of the control room first? Start with [TUTORIAL-101.md](TUTORIAL-101.md) or [GUIDE.md](GUIDE.md).
> Ready to record a tutorial video of this feature itself? A dogfoodable storyboard lives at [MANUAL-RECORDING-TUTORIAL-VIDEO.yaml](MANUAL-RECORDING-TUTORIAL-VIDEO.yaml).

---

## How it works at a glance

```mermaid
flowchart LR
  subgraph Presenter["What YOU see while presenting"]
    APP["Managed Chromium Window\n(100% clean app DOM)"]
    HUD["macOS Floating HUD\n(click-through, sharingType = .none)"]
    COMP["Presenter Companion\n(teleprompter, VU meter, Cut button)"]
    HUD -.->|"rings & pills over target"| APP
  end

  subgraph Pipeline["What gets RECORDED & RENDERED"]
    TAKE["takes/take-NNN/\nraw.mp4 (CFR) + mic.wav + events.jsonl\n+ layout.jsonl + cursor.jsonl"]
    WHISPER["Local faster-whisper\nword timestamps → VO vN (kind: recorded)"]
    CUT["Cut-Trim Review\nCoupled 1:1 Edit (speed = 1.0)"]
    ANN["Annotations & PII Redactions\n({mark}, {text}, {layout}, {word})"]
    RENDER["Branded Render + Subtitles\n+ Interactive HTML + QA"]
  end

  APP -->|"ScreenCaptureKit or CDP\n(zero DOM overlays)"| TAKE
  COMP -->|"MediaRecorder chunks\n+ loudnorm cleanup"| TAKE
  HUD x--x|"excluded from capture"| TAKE
  TAKE --> WHISPER --> CUT --> ANN --> RENDER
```

Every manual recording produces a **standard `take-NNN`** on the project's branching graph. Unlike automated takes (where Edit bends video speed to fit separate TTS audio), manual takes use a **coupled 1:1 Edit** (`speed = 1.0`) so your screen and voice stay naturally locked — while still letting you excise `[CUT]` retake windows, apply AI or manual annotations, wrap in your Brand package, or even branch later to replace your scratch voice with TTS.

---

## 0. Prerequisites & macOS permissions

### Check readiness with `/demo doctor`

Run inside Pi (or from the repo root in **fish**):

```fish
node extensions/demo-recording/cli.ts doctor
```

Look for the **`macOS native capture`** row:

| Status | Meaning | What happens when you click **Record take** |
|---|---|---|
| `✔ ScreenCaptureKit ready, floating HUD ready` | macOS 13+, `swiftc` available, Screen Recording permission granted | Uses native **ScreenCaptureKit** (60 fps hardware H.264, real OS cursor, clean viewport crop) + capture-excluded **floating HUD** |
| `⚠ Screen Recording permission not granted` | Terminal/host app not yet enabled in macOS Privacy settings | Under `backend: "auto"`, automatically falls back to **Playwright CDP screencast** (zero permissions needed) + **floating HUD** |
| Non-macOS (Linux / Windows) | Native macOS helpers unavailable | Uses **Playwright CDP screencast** + Companion strip guides |

### Granting macOS Screen Recording permission (optional, for native 60 fps capture)

1. Open **System Settings → Privacy & Security → Screen & System Audio Recording**.
2. Enable your terminal app (Ghostty, iTerm2, Warp, Terminal, etc.) where Pi runs.
3. **Quit and reopen** the terminal app (macOS requires a restart for TCC changes to apply).
4. Re-run `/demo doctor` to verify `✔ ScreenCaptureKit ready`.

### Key settings (`Config → Recording & capture`)

| Setting | Default | What it controls |
|---|---|---|
| `presenter.recording.backend` | `"auto"` | `"auto"` (ScreenCaptureKit when headed & permitted, else CDP), `"screencapturekit"` (fail fast if unavailable), or `"cdp"` |
| `presenter.recording.normalizeAudio` | `true` | Applies `highpass=f=80` + EBU R128 `loudnorm` to `mic.wav` |
| `presenter.recording.showCursor` | `true` | Includes the real macOS cursor in ScreenCaptureKit captures |
| `presenter.recording.captureAppAudio` | `false` | Captures browser/app audio via ScreenCaptureKit, aligned by presentation timestamp and mixed gently beneath your microphone |

---

## Use Case 1: Pure manual walkthrough (`Follow` mode + live narration)

Best when you want to drive the app naturally at your own pace while speaking directly to your audience.

1. **Open the Storyboard** you want to present and click **Storybook… → Launch Live Presenter** (either **Wide Strip** or **Vertical Sidebar**).
2. Click **Launch app & follow/drive** to open the managed Chromium window (reuses your saved login session automatically).
3. Keep Mode set to **Follow** (and **Auto-proceed: ON** so navigating to a scene's URL or ARIA milestone advances your teleprompter automatically with a 5 s **Undo** bar).
4. Choose your microphone from the **Microphone input** dropdown (or select **No mic (video only)** for a silent walkthrough).
5. Click **● Record take**.
   - **See:** Your browser prompts for mic permission the first time; once active, the button turns red (**● Stop & save (0:00)**), the live **Mic VU meter** moves as you speak, and **End session** / **Close app window** lock so you can't accidentally cancel mid-take.
   - **Behind the scenes:** Capture starts on a unified `t0` clock while passive read-only listeners log every scene change, cue `@mark`, click target box, route change, scroll, and throttled DOM layout snapshot (`layout.jsonl`).
6. Walk through the app and narrate naturally.
   - *Tip:* You can freely switch tabs in the Control Room (for example, peeking at another screen) and come back to `#/presenter` — the microphone store lives above the route view, so your mic stream and upload queue stay uninterrupted!
7. Click **● Stop & save**.
   - **See:** Status briefly shows **Finalizing…**, then a green banner reports **`take-NNN` saved (VO vN)** with a **Review & build edit →** link.
   - **Behind the scenes:** Video is normalized to exact CFR `raw.mp4`, `mic.wav` is loudness-normalized, keyframes & scene analysis are generated, per-scene WAVs are sliced, and local `faster-whisper` transcribes your speech once (seeded with your storyboard cues as vocabulary hints) into `vo/script.vN.md` (`kind: recorded`) and `vo/audio/vN.json` (`engine: "human-mic"`).

---

## Use Case 2: Hybrid co-pilot (`Drive` + `Follow` in one take)

Best when a demo has tedious setup steps (typing long queries, clicking through multi-step filters) that you want automated while you narrate and manually explore the payoff screen.

1. Start a manual recording just like Use Case 1.
2. On a setup scene, click **Mode: Follow** to switch to **Drive / Assist**.
3. Click **Next** (or **Run cue**) — the managed browser safely executes that cue's storyboard steps (with the same destructive-action & origin safety guardrails as automated takes) and pauses cleanly on the settled screen so you can talk through the result.
4. Click **Mode: Drive / Assist** to switch back to **Follow** whenever you want to take the wheel and click/scroll freely.
5. Both driven steps and manual clicks share the same continuous `raw.mp4`, `mic.wav`, `events.jsonl`, and `layout.jsonl`!

---

## Use Case 3: Presenting with invisible floating HUD overlays ON

Best when you want crisp on-screen reminders showing *which button to click next* without burning overlays into the recorded video.

1. In the Presenter Companion, toggle **Live overlays: ON**.
   - Before you hit Record, you'll see the normal highlight ring around the current cue's target element.
2. Click **● Record take**.
   - **See (on macOS):** The recorder strips all DOM overlay nodes from the app page and launches the **floating macOS HUD** (`NSWindow` with `ignoresMouseEvents = true` and `sharingType = .none`). You still see the accent highlight ring + callout pill floating directly above the button, you can click straight through it, and it tracks scrolling, resizing, and window moves.
   - **See (in the recording):** **Zero overlays.** CDP screencast cannot see separate OS windows, and macOS ScreenCaptureKit excludes `sharingType = .none` windows automatically.
3. On non-macOS (or if `swiftc` is unavailable), the app DOM still stays 100% clean during recording while the Companion strip displays the current target & cue beats.

---

## Use Case 4: Recovering from stumbles with `[CUT]` markers & Cut-Trim review

You never have to restart a 5-minute demo because of one flubbed sentence.

1. Whenever you stumble mid-recording:
   - Press **`Ctrl+Opt+M`** (with macOS **Global hotkeys: ON**) or click **Cut marker** in the Companion strip.
   - Pause half a second, then cleanly re-deliver the sentence (or click back to the cue and redo it).
2. After clicking **● Stop & save**, click **Review & build edit →** (opens **Recording → `take-NNN`**).
3. In the **Manual Recording · Voice & Cut Trim** card below the player:
   - Play the raw take — your `mic.wav` plays synchronized with `raw.mp4` using the video as the authoritative clock.
   - Click any logged **`[CUT]` marker chip** to jump straight to that moment.
   - Every logged marker pre-populates an editable `[Start, End]` cut range. Use **`= playhead`** (or type `m:ss.d` timestamps) to dial in exact cut edges, click **+ Add cut around playhead** for any unmarked pauses, or click **Remove** to keep a stretch.
   - Watch the live **Kept** duration update as you edit.
4. Click **Build coupled edit & draft**.
   - **Behind the scenes:** Writes `edit/timeline.vN.json` (`coupled: true`, `speed = 1.0`), excising every confirmed cut range identically from BOTH video and audio, shifts all `@mark` and Whisper `{ word }` anchors around the cuts, and renders a fast 960×540 **Draft** preview.
   - Need to tweak a cut later? Adjust the ranges and click **Build coupled edit & draft** again — if you already added annotations or PII redactions for this take, the rebuilt draft preserves them automatically!

---

## Use Case 5: Full Annotations, PII redactions, Branded Render & Interactive HTML

Because your manual take has full `layout.jsonl`, `events.jsonl`, and Whisper word timings, **every downstream stage works identically to an automated take**:

1. **Approve your recording & recorded VO:**
   - In **Recording**, click **Approve & use** on `take-NNN`.
   - In **Voice over**, review the auto-transcribed `vN` (`kind: recorded`), play each scene's sliced `mic.wav`, and click **Approve & use**.
2. **Add Annotations (or skip them):**
   - Open **Annotations** and click **Re-suggest** (or add items manually).
   - Every target mode works: `{ text, role }` (from `layout.jsonl`), `{ layout }`, `{ box }`, and every anchor mode works: `{ mark }`, `{ sceneStart }`, and **`{ word }`** (anchored to the exact word YOU actually spoke!).
   - **Automatic PII redactions** scan your manual take's `layout.jsonl` just like automated takes.
   - Prefer a clean branded wrapper with zero zooms/callouts? Click **Use no annotations** in the Annotations tab.
   - Approve the annotation version.
3. **Final Render & QA:**
   - Open **Render**, pick your **Brand** package(s), toggle **Subtitles** (auto-built from your Whisper word timings!), **Logo bug**, and **Interactive HTML** (`bundle` or `standalone`), and run **Final render**.
   - Automatic **QA** checks media integrity, spoken values vs. screen text, sync drift, and redaction coverage.

---

## Use Case 6: Branching a manual take to swap your voice with TTS

Love the way you clicked through the app live, but want studio AI narration (or a localized/re-scripted version) without re-recording the screen?

1. Open **Voice over** on your recorded `vN` (`kind: recorded`).
   - *Safety guard:* Direct **Make the voice (TTS)** is blocked on `vN` so you can never accidentally overwrite your original recorded microphone manifest.
2. Edit any section in the Voice tab and click **Save version** (or ask the Director to draft a new VO version from `take-NNN`).
   - **Behind the scenes:** Saving an edited copy automatically strips `kind: recorded` on the new version `v(N+1)` while leaving your original live recording `vN` 100% immutable!
3. Approve `v(N+1)` and click **Make the voice** — you now have two parallel branches on the **Map** (`#/map`): one with your live human voice (`vN`, coupled 1:1 edit) and one with synthesized TTS (`v(N+1)`, audio-led sync edit), sharing the exact same manual screen capture!

---

## Troubleshooting & FAQ

| Symptom | Cause | Fix |
|---|---|---|
| Badge says **Clean capture** instead of **Native macOS capture** | `backend: "auto"` fell back to CDP (headless window, missing Screen Recording TCC permission, minimized window, or ambiguous Chromium window title) | Run `/demo doctor`, grant Screen Recording permission & restart terminal, ensure only the managed page is visible, or keep CDP (works great with zero permissions!) |
| **Mic recorded · Whisper failed** badge on Cut-Trim card | Local `uv` / `faster-whisper` could not run or download the model | Your `mic.wav` and coupled video/audio edit still work 100%! Run `/demo doctor` to fix `uv`, then re-run alignment or render without subtitles/word anchors |
| Recorded **No mic (video only)** — will QA fail? | No! | Video-only coupled timelines omit narration clips (`audioFile: null`), so QA sets `expectsAudio = false` and passes integrity cleanly |
| Accidentally closed a second Companion popout while recording | Server still owns capture if another window owns the mic | Use the **Cancel `take-NNN`…** button on any Companion view to abort an orphaned capture cleanly |
| Browser crashed or closed mid-take | Managed browser exited unexpectedly | The server aborts the take cleanly as `failed` (discardable in the Recording tab), and the background status poller automatically releases your hardware microphone even if you navigated to another tab |
