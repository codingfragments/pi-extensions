---
name: demo-onboard
description: Detailed onboarding & optional Autopilot ("one clean run") kickoff for a demo-recording project — runs a hard-capped 5-minute recon pass (access/login check, local sources, optional bounded public web research, fast nav crawl), then grills the user with concrete opinions on focus, audience, stance, tone/voice, length, brand & settings before handing off to either standard human-gated mode or a user-granted Autopilot first-cut run. Use for `/demo onboard`, when the user wants a thorough initial setup, or when they ask for a quick first-cut / autopilot run.
---

# Detailed Onboarding & Autopilot ("One Clean Run")

Use this skill whenever the user runs `/demo onboard`, asks for a thorough initial setup, or wants one clean first-cut autopilot run.

**Detailed Onboarding is standalone:** it works identically whether the user chooses normal human-gated production afterward OR opts into a time-bounded Autopilot run.

---

## Step 1 — Hard-capped Recon Pass (5 min max)

1. Run `demo_rec_onboard(action="recon")` (respects `onboarding.reconMaxMin`, default 5 min hard cap — never exceed it).
2. **If `access.state` is `"login-required"` or `"unreachable"`:**
   - Pause immediately and ask the user via `ask_user_question`:
     - **Log in now & resume recon (Recommended)** — tell them to run `/demo login` (or use the Project tab Login button), then re-run `demo_rec_onboard(action="recon")`.
     - **Continue with local sources + public web only** — re-run `demo_rec_onboard(action="recon", sourcesOnly=true)`.
     - **Fix URL / stop here** — let the user check the target app URL first.
3. **Optional bounded public web context (only when `onboarding.webSearch` is true and the product is public):**
   - Run at most 1–2 crisp `web_search` queries for public product positioning / competitor contrast.
   - **Never** put credentials, internal URLs, private customer names, or pasted logs in a web query.

---

## Step 2 — Opinionated Grill (structured `ask_user_question` rounds)

Share a concise summary of what recon saw (routes, headings, access, existing sources/TODOs) along with **your concrete opinions** (what looks strongest to demo, what looks thin or risky, what audience angle will land best).

Then grill the user through `ask_user_question` in 1–2 tight batches (3–4 questions per batch, always putting your recommended choice first):

- **Batch 1 — Story & positioning:**
  1. **Audience & stance** (e.g. technical evaluator / skeptical peer, product showcase, executive overview)
  2. **Focus areas & what to skip** (concrete choices derived from the crawled routes!)
  3. **Depth & target length** (`poc` / `showcase` / `sales` + single target length like `3 min`, `5 min`, `10 min`)
  4. **Tone, voice & comparison anchor** (what the viewer already knows + which competitor/workflow to contrast against)
- **Batch 2 — Production & execution settings:**
  1. **Brand & output format** (brand package + `render.interactive`: `none` / `bundle` / `standalone` / `both`)
  2. **Speed & parallelism** (discovery lanes `1..3`, recording workers `1..3`)
  3. **Run mode** — **Standard human-gated mode** vs **Autopilot first-cut run** (30 min wall-time default, max 3 auto-heals, max 2 QA fix passes, TTS spend cap; leaves final render as an unapproved first cut for review)

---

## Step 3 — Persist Decisions Cleanly

1. Write the finalized `brief.md` via `demo_rec_project(action="write_brief")` (zero TODOs left).
2. Record key focus/skip/angle decisions via `demo_rec_project(action="note")` so every downstream role sees them.
3. For any project config overrides the user chose (e.g. `render.interactive`, `discovery.lanes`, `recording.workers`, `voiceName`), present the config diff via `demo_rec_config(action="set", scope="project")` and write once confirmed.

---

## Step 4 — Handoff (Standard vs Autopilot)

- **If the user chose Standard mode:** summarize the finalized brief & settings and offer `/demo discover` as the next step.
- **If the user chose Autopilot ("One Clean Run"):**
  - **You CANNOT grant an Autopilot lease yourself.**
  - Present the exact run summary (wall-time limit, TTS character cap, max 3 auto-heals, max 2 QA fix passes, and the unconditional hard stops: login expiry, destructive actions, broken files / leaking redactions).
  - Ask the user to grant the lease via **`/demo autopilot start [wall-min] [max-tts-chars]`** or the Project tab's **Onboard & Autopilot → Start Autopilot first cut…** modal (and stop any time via **`/demo autopilot stop`** or the live **Stop Autopilot** banner).
  - Once `demo_rec_autopilot(action="status")` shows `ACTIVE`, execute the pipeline smoothly end-to-end:
    - Discovery → Discovery report → Storyboard (auto-approved under lease) → Recording (auto-fixes minor mismatches & up to `maxAutoHeals` heals if needed; auto-approved under lease) → Take analysis → Voice-over (auto-approved) → TTS (within `maxTtsChars`) → Edit & Annotations (auto-approved) → Final Render (+ Interactive HTML if configured) → QA (up to `maxQaFixPasses` fix passes on fixable findings; **immediately stop on hard integrity/redaction stops or cap/time expiry**).
  - End by presenting the **Autopilot first cut** summary: final render / interactive links, every auto-approval & auto-fix taken, spend & wall-time used, and any remaining QA notes for the user's review.
