#!/usr/bin/env python3
"""
Generate and post/update a self-contained Prompt Timeline PR comment (zero external hosting).

Scans local Pi session logs overlapping the current PR's commits/branch/files,
extracts conversations (starting prompt + ask_user_question decisions + threaded
follow-ups/nudges) with <details open> by default, runs a secret/PII hygiene
check, and either prints a dry-run preview (default) or creates/updates a single
living PR comment in place via `gh api` (`<!-- prompt-timeline:pr-comment -->`).

Usage:
  python3 pr_comment.py                     # dry-run preview for current branch
  python3 pr_comment.py --post              # create or update PR comment in place
  python3 pr_comment.py --pr 191 --post     # target a specific PR number
  python3 pr_comment.py --gh-user leika --post
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

# Reuse core parsing, Q&A extraction, turn classification, and hygiene from build.py
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import build as pt_build  # noqa: E402
import discover as pt_discover  # noqa: E402

MARKER = "<!-- prompt-timeline:pr-comment -->"
MAX_COMMENT_CHARS = 60000  # Safely under GitHub's 65,536-char comment cap


# ---------------------------------------------------------------------------
# Git & GitHub Helpers
# ---------------------------------------------------------------------------

def run_git(repo: Path, args: list[str]) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True, stderr=subprocess.DEVNULL).strip()


def gh_env(gh_user: str | None) -> dict[str, str]:
    env = dict(os.environ)
    if gh_user:
        tok = subprocess.check_output(["gh", "auth", "token", "--user", gh_user], text=True).strip()
        if tok:
            env["GH_TOKEN"] = tok
    return env


def run_gh(repo: Path, args: list[str], env: dict[str, str], stdin_text: str | None = None) -> str:
    proc = subprocess.run(
        ["gh", *args],
        cwd=str(repo),
        env=env,
        input=stdin_text,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args)} failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout.strip()


def parse_owner_repo(repo_url: str) -> str:
    m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", repo_url)
    if not m:
        raise RuntimeError(f"Could not parse GitHub owner/repo from remote URL: {repo_url}")
    return m.group(1)


def resolve_base_ref(repo: Path, explicit_base: str | None) -> str:
    if explicit_base:
        return explicit_base
    for cand in ("origin/main", "main", "origin/master", "master"):
        try:
            run_git(repo, ["rev-parse", "--verify", cand])
            return cand
        except Exception:
            continue
    return "HEAD~1"


def get_branch_context(repo: Path, base_ref: str) -> dict[str, Any]:
    branch = run_git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])
    head_sha = run_git(repo, ["rev-parse", "--short", "HEAD"])
    try:
        merge_base = run_git(repo, ["merge-base", base_ref, "HEAD"])
        commit_range = f"{merge_base}..HEAD"
    except Exception:
        commit_range = f"{base_ref}..HEAD"

    raw_log = ""
    try:
        raw_log = run_git(repo, ["log", "--reverse", "--format=%H\t%h\t%aI\t%s", commit_range])
    except Exception:
        pass

    commits = []
    for line in raw_log.splitlines():
        if not line.strip():
            continue
        full_sha, short_sha, iso_ts, subj = line.split("\t", 3)
        commits.append({
            "sha": full_sha,
            "short_sha": short_sha,
            "dt": pt_build.parse_iso(iso_ts),
            "ts": iso_ts,
            "subject": subj,
        })

    # Fallback when running on a single commit or after merge with --since
    touched_files: set[str] = set()
    try:
        diff_out = run_git(repo, ["diff", "--name-only", f"{base_ref}...HEAD"])
        for f in diff_out.splitlines():
            if f.strip():
                touched_files.add(f.strip())
    except Exception:
        pass

    return {
        "branch": branch,
        "head_sha": head_sha,
        "base_ref": base_ref,
        "commits": commits,
        "touched_files": touched_files,
    }


def detect_pr_meta(repo: Path, pr_num: int | None, env: dict[str, str]) -> dict[str, Any] | None:
    cmd = ["pr", "view"]
    if pr_num is not None:
        cmd.append(str(pr_num))
    cmd.extend(["--json", "number,title,url,baseRefName,headRefName,createdAt"])
    try:
        out = run_gh(repo, cmd, env)
        return json.loads(out)
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Session Extraction Scoped to This PR (Multi-Session & Multi-Push Aware)
# ---------------------------------------------------------------------------

def load_session_turns_with_signals(
    path: Path,
    sid: str,
    branch: str,
    pr_num: int | None,
    touched_files: set[str],
) -> list[dict[str, Any]]:
    """Parse a session JSONL and annotate each user prompt with PR relevance signals."""
    turns: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    pending_qa: dict[str, Any] = {}
    last_asst_text = ""

    branch_re = re.compile(rf"\b{re.escape(branch)}\b") if branch and branch not in ("HEAD", "main", "master") else None
    pr_re = re.compile(rf"(#{pr_num}\b|/pull/{pr_num}\b|\bpr\s+{pr_num}\b)", re.I) if pr_num else None

    with path.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            if ev.get("type") == "compaction":
                if cur is not None:
                    cur["compactions_after"] += 1
                continue
            if ev.get("type") != "message":
                continue
            msg = ev.get("message", {})
            role = msg.get("role")
            ts = ev.get("timestamp", "")
            if role == "user":
                raw_txt = pt_build.extract_text(msg.get("content", "")).strip()
                if not raw_txt or raw_txt.startswith("Continue the previous task from the compacted state"):
                    continue
                skill_name, visible_txt, skill_body = pt_build.split_skill_wrapper(raw_txt)
                dt = pt_build.parse_iso(ts)
                prev_q = "?" in last_asst_text.strip()[-260:] if last_asst_text else False
                cur = {
                    "session_id": sid,
                    "session_file": path.name,
                    "ts": ts,
                    "dt": dt,
                    "visible_text": visible_txt,
                    "skill_name": skill_name,
                    "skill_body": skill_body,
                    "words": len(visible_txt.split()),
                    "chars": len(visible_txt),
                    "prev_asst_question": prev_q,
                    "asst_turns": 0,
                    "tool_calls": 0,
                    "models": Counter(),
                    "compactions_after": 0,
                    "prs": [],
                    "qa": [],
                    "phase": "pr",
                    "phase_color": "--p1",
                    "phase_title": "PR Timeline",
                    # Relevance signals
                    "hit_branch_create": False,
                    "hit_branch_ref": bool(branch_re and branch_re.search(visible_txt)),
                    "hit_pr_ref": bool(pr_re and pr_re.search(visible_txt)),
                    "hit_touched_file": False,
                }
                turns.append(cur)
            elif role == "assistant":
                t = pt_build.extract_text(msg.get("content", "")).strip()
                if t:
                    last_asst_text = t
                model = msg.get("model", "")
                if cur is not None:
                    cur["asst_turns"] += 1
                    if model:
                        cur["models"][model] += 1
                for c in (msg.get("content") or []):
                    if not isinstance(c, dict) or c.get("type") not in ("toolCall", "tool_use"):
                        continue
                    if cur is not None:
                        cur["tool_calls"] += 1
                    tname = c.get("name", "")
                    targs = c.get("arguments", c.get("input", {}))
                    if tname == "ask_user_question":
                        pending_qa[c.get("id", "")] = targs
                    if cur is not None and isinstance(targs, dict):
                        if tname == "bash":
                            cmd_str = str(targs.get("command", ""))
                            if branch_re and branch_re.search(cmd_str):
                                cur["hit_branch_ref"] = True
                                if re.search(r"git\s+(checkout\s+-b|switch\s+-c)\b", cmd_str):
                                    cur["hit_branch_create"] = True
                            if pr_re and pr_re.search(cmd_str):
                                cur["hit_pr_ref"] = True
                        elif tname in ("write", "edit"):
                            fpath = str(targs.get("path", "")).lstrip("./")
                            if any(fpath == tf or fpath.endswith("/" + tf) for tf in touched_files):
                                cur["hit_touched_file"] = True
            elif role == "toolResult" and msg.get("toolName") == "ask_user_question":
                if msg.get("isError"):
                    continue
                rtxt = pt_build.extract_text(msg.get("content", ""))
                if rtxt.startswith("User has answered") and cur is not None:
                    parsed_qas = pt_build.parse_ask_user_question(pending_qa.get(msg.get("toolCallId", ""), {}), rtxt)
                    if parsed_qas:
                        cur["qa"].extend(parsed_qas)
    return turns


def select_pr_prompts(
    repo: Path,
    sessions_root: Path,
    ctx: dict[str, Any],
    pr_num: int | None,
    since_dt: datetime | None,
    lookback_mins: int = 45,
) -> list[dict[str, Any]]:
    """
    Collect all prompts across local Pi sessions that belong to this PR's work,
    including follow-up pushes made in later sessions.
    """
    prefix = pt_discover.encode_cwd_prefix(repo)
    matching_dirs = [d for d in sorted(sessions_root.iterdir()) if d.is_dir() and d.name.startswith(prefix)] if sessions_root.exists() else []
    commits = ctx["commits"]
    branch = ctx["branch"]
    touched = ctx["touched_files"]

    # Build commit time clusters (commits separated by > 2h form distinct push waves)
    clusters: list[tuple[datetime, datetime]] = []
    for c in commits:
        if clusters and (c["dt"] - clusters[-1][1]).total_seconds() <= 2 * 3600:
            clusters[-1] = (clusters[-1][0], c["dt"])
        else:
            clusters.append((c["dt"], c["dt"]))

    first_commit_dt = commits[0]["dt"] if commits else None
    now_dt = datetime.now(timezone.utc)

    selected: list[dict[str, Any]] = []
    s_counter = 0

    for d in matching_dirs:
        for jp in sorted(d.glob("*.jsonl")):
            # Fast mtime pre-filter if we have commits or since_dt
            mtime = datetime.fromtimestamp(jp.stat().st_mtime, tz=timezone.utc)
            cutoff = since_dt or (first_commit_dt - timedelta(hours=3) if first_commit_dt else None)
            if cutoff and mtime < cutoff:
                continue

            s_counter += 1
            turns = load_session_turns_with_signals(jp, f"S{s_counter}", branch, pr_num, touched)
            if not turns:
                continue

            if since_dt is not None:
                for t in turns:
                    if t["dt"] >= since_dt:
                        selected.append(t)
                continue

            # Determine which indices in this session belong to this PR
            keep = [False] * len(turns)

            # 1. Explicit branch creation anchor (strongest signal: isolates this PR inside a multi-PR session!)
            branch_create_idxs = [i for i, t in enumerate(turns) if t["hit_branch_create"]]
            if branch_create_idxs:
                anchor = branch_create_idxs[0]
                # Walk back up to 3 planning/decision turns within lookback_mins of the branch-create prompt
                start_i = anchor
                for back in range(anchor - 1, max(-1, anchor - 4), -1):
                    gap = (turns[start_i]["dt"] - turns[back]["dt"]).total_seconds()
                    if gap <= lookback_mins * 60:
                        # Stop walking back if that turn clearly closed out an earlier PR merge
                        low = turns[back]["visible_text"].lower()
                        if re.search(r"\b(push and merge|please push and merge|merge the pr)\b", low):
                            break
                        start_i = back
                    else:
                        break
                # End at the last commit + 10m (or end of session if still on this branch)
                end_dt = (clusters[-1][1] + timedelta(minutes=10)) if clusters else now_dt
                for i in range(start_i, len(turns)):
                    if turns[i]["dt"] <= max(end_dt, turns[anchor]["dt"] + timedelta(minutes=15)) or turns[i]["hit_branch_ref"] or turns[i]["hit_pr_ref"] or turns[i]["hit_touched_file"]:
                        keep[i] = True
            else:
                # 2. Later follow-up session (e.g. review fix pushed in a fresh session!) or session without branch-create command
                for i, t in enumerate(turns):
                    if t["hit_branch_ref"] or t["hit_pr_ref"]:
                        keep[i] = True
                        continue
                    for c_start, c_end in clusters:
                        if (c_start - timedelta(minutes=lookback_mins)) <= t["dt"] <= (c_end + timedelta(minutes=10)):
                            if t["hit_touched_file"] or len(clusters) > 0:
                                keep[i] = True
                                break
                # If a session only had touched-file/PR hits, include nearby follow-ups within 15m of any kept turn
                if any(keep):
                    for i, t in enumerate(turns):
                        if keep[i]:
                            continue
                        if i > 0 and keep[i - 1] and (t["dt"] - turns[i - 1]["dt"]).total_seconds() <= 15 * 60:
                            if pt_build.classify_turn(t) in ("gate", "nudge", "answer"):
                                keep[i] = True

            for i, flag in enumerate(keep):
                if flag:
                    selected.append(turns[i])

    selected.sort(key=lambda p: p["dt"])
    for idx, p in enumerate(selected, 1):
        p["idx"] = idx
        p["gap_s"] = 0.0 if idx == 1 else (p["dt"] - selected[idx - 2]["dt"]).total_seconds()
    return selected


# ---------------------------------------------------------------------------
# Hygiene, Redaction & GitHub-Flavored Markdown Formatting
# ---------------------------------------------------------------------------

PATH_REDACT_RE = re.compile(r"/(?:Users|home)/[A-Za-z0-9._-]+/")


def redact_text(text: str, redact_paths: bool) -> str:
    if not redact_paths:
        return text
    return PATH_REDACT_RE.sub("~/", text)


def scan_extra_warnings(prompts: list[dict[str, Any]], block_hosts: list[str]) -> list[str]:
    warns = []
    patterns = [re.compile(re.escape(h), re.I) for h in block_hosts if h.strip()]
    for p in prompts:
        for pat in patterns:
            if pat.search(p["visible_text"]):
                warns.append(f"Prompt #{p['idx']:02d} mentions blocked host pattern '{pat.pattern}'")
    return warns


def md_table_cell(text: str) -> str:
    clean = re.sub(r"\s+", " ", text.strip())
    return clean.replace("|", "\\|") or "—"


def md_blockquote(text: str, max_chars: int = 2600) -> str:
    t = text.strip()
    if len(t) > max_chars:
        t = t[:max_chars].rstrip() + "\n… *(truncated for PR comment size)*"
    return "\n".join(f"> {line}" if line.strip() else ">" for line in t.splitlines())


def format_followup_line(fp: dict[str, Any], max_chars: int = 900) -> str:
    txt = fp["visible_text"].strip()
    if len(txt) > max_chars:
        txt = txt[:max_chars].rstrip() + " … *(truncated)*"
    role = fp.get("turn_role", "follow-up")
    ts = pt_build.fmt_dt_short(fp["dt"])
    if "\n" in txt:
        indented = "\n".join("  > " + l if l.strip() else "  >" for l in txt.splitlines())
        return f"- **`#{fp['idx']:02d}` · {role}** (`{ts}`, {fp['words']}w)\n{indented}"
    return f"- **`#{fp['idx']:02d}` · {role}** (`{ts}`, {fp['words']}w): {txt}"


def render_pr_comment_md(
    convs: list[dict[str, Any]],
    prompts: list[dict[str, Any]],
    ctx: dict[str, Any],
    pr_num: int | None,
    redact_paths: bool,
    followup_cap: int = 900,
) -> str:
    total_words = sum(p["words"] for p in prompts)
    total_qas = sum(len(c["qas"]) for c in convs)
    total_turns = sum(c["asst_turns"] for c in convs)
    total_tools = sum(c["tool_calls"] for c in convs)
    models = Counter()
    for p in prompts:
        models.update(p["models"])
    model_str = ", ".join(f"`{m.split('/')[-1]}`" for m, _ in models.most_common(3)) or "`unknown`"

    pr_label = f"PR #{pr_num}" if pr_num else f"Branch `{ctx['branch']}`"
    commit_cnt = len(ctx["commits"])
    commit_lbl = f"{commit_cnt} commit" + ("s" if commit_cnt != 1 else "")
    conv_lbl = f"{len(convs)} conversation" + ("s" if len(convs) != 1 else "")
    prompt_lbl = f"{len(prompts)} prompt" + ("s" if len(prompts) != 1 else "")
    qa_lbl = f"{total_qas} `ask_user_question` decision" + ("s" if total_qas != 1 else "")

    lines = [
        MARKER,
        f"## Prompt Timeline — {pr_label}",
        "",
        f"> **{conv_lbl}** · **{prompt_lbl}** ({total_words:,} words) · **{qa_lbl}** · "
        f"**{total_turns}** turns · **{total_tools}** tool calls · **{commit_lbl}** · models: {model_str}",
        "",
    ]

    for c in convs:
        t_start = pt_build.fmt_dt_short(c["start_dt"])
        t_span = f" · span {pt_build.fmt_duration(c['span_s'])}" if c["span_s"] >= 60 else ""
        qa_tag = f" · {len(c['qas'])} decisions" if c["qas"] else ""
        lines.append(f"### C{c['idx']:02d} — {redact_text(c['title'], redact_paths)}")
        lines.append(
            f"*{t_start}{t_span} · {c['prompt_count']} prompt{'s' if c['prompt_count'] != 1 else ''} "
            f"({c['words']}w){qa_tag} · → {c['asst_turns']} turns, {c['tool_calls']} tools*"
        )
        lines.append("")
        lines.append("**Starting prompt:**")
        lines.append(md_blockquote(redact_text(c["starter"]["visible_text"], redact_paths)))
        lines.append("")

        if c["qas"]:
            lines.append("<details open>")
            lines.append(f"<summary><strong>Decisions via <code>ask_user_question</code> ({len(c['qas'])})</strong></summary>")
            lines.append("")
            lines.append("| Topic | Chosen Option | User Note |")
            lines.append("|---|---|---|")
            for qa in c["qas"]:
                h = md_table_cell(redact_text(qa["header"], redact_paths))
                a = md_table_cell(redact_text(qa["answer"], redact_paths))
                n = md_table_cell(redact_text(qa["note"], redact_paths)) if qa.get("note") else "—"
                lines.append(f"| **{h}** | {a} | {n} |")
            lines.append("")
            lines.append("</details>")
            lines.append("")

        if c["followups"]:
            lines.append("<details open>")
            lines.append(f"<summary><strong>Follow-ups, answers &amp; nudges ({len(c['followups'])})</strong></summary>")
            lines.append("")
            for fp in c["followups"]:
                fp_copy = dict(fp)
                fp_copy["visible_text"] = redact_text(fp["visible_text"], redact_paths)
                lines.append(format_followup_line(fp_copy, max_chars=followup_cap))
            lines.append("")
            lines.append("</details>")
            lines.append("")

        lines.append("---")
        lines.append("")

    updated_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    lines.append(
        f"<sub>Updated for `{ctx['head_sha']}` ({commit_lbl} on `{ctx['branch']}`) · {updated_at} · "
        f"auto-updated in place on new pushes via `prompt-timeline`</sub>"
    )
    return "\n".join(lines) + "\n"


def render_within_budget(
    convs: list[dict[str, Any]],
    prompts: list[dict[str, Any]],
    ctx: dict[str, Any],
    pr_num: int | None,
    redact_paths: bool,
) -> str:
    for cap in (900, 400, 200, 100):
        body = render_pr_comment_md(convs, prompts, ctx, pr_num, redact_paths, followup_cap=cap)
        if len(body) <= MAX_COMMENT_CHARS:
            return body
    return body[:MAX_COMMENT_CHARS - 80] + "\n\n*(truncated to fit GitHub PR comment size limit)*\n"


# ---------------------------------------------------------------------------
# Create or Update PR Comment In Place
# ---------------------------------------------------------------------------

def upsert_pr_comment(repo: Path, owner_repo: str, pr_num: int, body: str, env: dict[str, str]) -> tuple[str, str]:
    """Create or update the single marker-tagged PR comment in place. Returns (action, url)."""
    comments_json = run_gh(
        repo,
        ["api", f"repos/{owner_repo}/issues/{pr_num}/comments?per_page=100"],
        env,
    )
    comments = json.loads(comments_json) if comments_json else []
    existing_id = None
    for c in comments:
        if isinstance(c, dict) and MARKER in (c.get("body") or ""):
            existing_id = c.get("id")
            break

    payload = json.dumps({"body": body})
    if existing_id is not None:
        resp = run_gh(
            repo,
            ["api", "--method", "PATCH", f"repos/{owner_repo}/issues/comments/{existing_id}", "--input", "-"],
            env,
            stdin_text=payload,
        )
        data = json.loads(resp)
        return "updated", data.get("html_url", "")
    else:
        resp = run_gh(
            repo,
            ["api", "--method", "POST", f"repos/{owner_repo}/issues/{pr_num}/comments", "--input", "-"],
            env,
            stdin_text=payload,
        )
        data = json.loads(resp)
        return "created", data.get("html_url", "")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description="Generate and post/update a self-contained Prompt Timeline PR comment.")
    ap.add_argument("--repo", default=".", help="Path to git repository (default: .)")
    ap.add_argument("--base", default=None, help="Base branch/ref (default: auto-detect origin/main or main)")
    ap.add_argument("--pr", type=int, default=None, help="PR number (default: auto-detect from current branch)")
    ap.add_argument("--since", default=None, help="Optional ISO-8601 UTC start timestamp override")
    ap.add_argument("--sessions-root", default="~/.pi/agent/sessions", help="Pi sessions root directory")
    ap.add_argument("--no-redact-paths", action="store_true", help="Do not rewrite /Users/<name>/ to ~/")
    ap.add_argument("--block-host", action="append", default=[], help="Hostname/substring to warn about (repeatable)")
    ap.add_argument("--gh-user", default=None, help="GitHub CLI account for gh api calls without changing active login")
    ap.add_argument("--post", action="store_true", help="Create or update the PR comment on GitHub (default: dry-run)")
    ap.add_argument("--allow-hygiene-warnings", action="store_true", help="Allow --post even when blocked-host warnings appear")
    args = ap.parse_args()

    repo = Path(args.repo).expanduser().resolve()
    sessions_root = Path(args.sessions_root).expanduser().resolve()
    env = gh_env(args.gh_user)

    pr_meta = detect_pr_meta(repo, args.pr, env)
    pr_num = args.pr or (pr_meta.get("number") if pr_meta else None)
    base_ref = resolve_base_ref(repo, args.base or (pr_meta.get("baseRefName") if pr_meta else None))
    ctx = get_branch_context(repo, base_ref)
    since_dt = pt_build.parse_iso(args.since) if args.since else None

    prompts = select_pr_prompts(repo, sessions_root, ctx, pr_num, since_dt)
    if not prompts:
        print(
            f"[WARN] No local Pi prompts matched branch '{ctx['branch']}' "
            f"({len(ctx['commits'])} commits vs {base_ref}). Pass --since <ISO-UTC> to include manually.",
            file=sys.stderr,
        )
        return 1

    # Build conversations using build.py's shared conversation grouper
    convs = pt_build.build_conversations({"conversations": []}, prompts)

    # Hygiene scan (hard block on secrets/tokens!)
    secret_hits = pt_build.run_hygiene_scan(prompts)
    host_warns = scan_extra_warnings(prompts, args.block_host)

    redact_paths = not args.no_redact_paths
    body = render_within_budget(convs, prompts, ctx, pr_num, redact_paths=redact_paths)

    if secret_hits:
        print(f"[ERROR] Hygiene scan found {len(secret_hits)} potential secret(s):", file=sys.stderr)
        for h in secret_hits:
            print(f"  Prompt #{h['prompt']}: {h['rule']} -> {h['snippet']}", file=sys.stderr)
        if args.post:
            print("[ERROR] Refusing to post PR comment with potential secrets.", file=sys.stderr)
            return 2

    if host_warns:
        print(f"[WARN] Host hygiene warnings ({len(host_warns)}):", file=sys.stderr)
        for w in host_warns:
            print(f"  {w}", file=sys.stderr)
        if args.post and not args.allow_hygiene_warnings:
            print("[ERROR] Refusing to post with blocked-host warnings (pass --allow-hygiene-warnings to override).", file=sys.stderr)
            return 2

    if not args.post:
        print(body)
        print(
            f"[DRY-RUN] {len(convs)} conversation(s), {len(prompts)} prompt(s), "
            f"{sum(len(c['qas']) for c in convs)} Q&A decision(s), {len(body):,} chars, "
            f"hygiene={len(secret_hits)} secrets / {len(host_warns)} host warnings.",
            file=sys.stderr,
        )
        return 0

    if pr_num is None:
        print("[ERROR] Could not detect PR number for current branch. Open the PR first or pass --pr <N>.", file=sys.stderr)
        return 1

    repo_url = pt_build.derive_repo_url(repo)
    owner_repo = parse_owner_repo(repo_url)
    action, comment_url = upsert_pr_comment(repo, owner_repo, pr_num, body, env)
    print(f"[OK] PR comment {action}: {comment_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
