#!/usr/bin/env python3
"""
Fast discovery scanner for the prompt-timeline Pi skill.

Scans ~/.pi/agent/sessions/ for sessions matching a repository/cwd, summarizes
git commit/PR activity and candidate planning docs, and optionally prints a
compact numbered prompt index (with ask_user_question counts and merged PRs)
for editorial conversation curation.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def parse_iso(ts: str) -> datetime:
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    return datetime.fromisoformat(ts).astimezone(timezone.utc)


def extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"
        )
    return ""


def encode_cwd_prefix(path: Path) -> str:
    # Pi encodes cwd like /Users/foo/bar -> --Users-foo-bar--
    norm = str(path.resolve()).strip("/").replace("/", "-")
    return f"--{norm}"


def fmt_gap(seconds: float) -> str:
    s = max(0, int(round(seconds)))
    days, rem = divmod(s, 86400)
    hours, rem = divmod(rem, 3600)
    mins, _ = divmod(rem, 60)
    if days > 0:
        return f"+{days}d {hours}h"
    if hours > 0:
        return f"+{hours}h {mins}m" if mins else f"+{hours}h"
    if mins > 0:
        return f"+{mins}m"
    return f"+{s}s"


def scan_session_file(path: Path) -> dict[str, Any]:
    users = 0
    compactions = 0
    asst = 0
    tools = 0
    qa_calls = 0
    first_ts = ""
    last_ts = ""
    first_prompt = ""

    with path.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            ts = ev.get("timestamp", "")
            if ts:
                if not first_ts:
                    first_ts = ts
                last_ts = ts
            etype = ev.get("type")
            if etype == "compaction":
                compactions += 1
            elif etype == "message":
                msg = ev.get("message", {})
                role = msg.get("role")
                if role == "user":
                    txt = extract_text(msg.get("content", "")).strip()
                    if not txt or txt.startswith("Continue the previous task from the compacted state"):
                        continue
                    users += 1
                    if not first_prompt:
                        first_prompt = re.sub(r"\s+", " ", txt)[:110]
                elif role == "assistant":
                    asst += 1
                    for c in (msg.get("content") or []):
                        if isinstance(c, dict) and c.get("type") in ("toolCall", "tool_use"):
                            tools += 1
                elif role == "toolResult" and msg.get("toolName") == "ask_user_question":
                    if not msg.get("isError"):
                        rtxt = extract_text(msg.get("content", ""))
                        if rtxt.startswith("User has answered"):
                            qa_calls += 1

    return {
        "dir": str(path.parent),
        "file": path.name,
        "bytes": path.stat().st_size,
        "first_ts": first_ts,
        "last_ts": last_ts,
        "prompts": users,
        "compactions": compactions,
        "asst": asst,
        "tools": tools,
        "qa_calls": qa_calls,
        "first_prompt": first_prompt,
    }


def git_commits(repo: Path, subpath: str) -> list[dict[str, Any]]:
    cmd = ["git", "-C", str(repo), "log", "--reverse", "--format=%h\t%aI\t%s"]
    if subpath:
        cmd.extend(["--", subpath])
    try:
        out = subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL)
    except Exception:
        return []
    pr_re = re.compile(r"\(#(\d+)\)\s*$")
    commits = []
    for line in out.splitlines():
        if not line.strip():
            continue
        sha, ts, subj = line.split("\t", 2)
        m = pr_re.search(subj)
        commits.append({
            "sha": sha,
            "ts": ts,
            "dt": parse_iso(ts),
            "subject": subj,
            "pr": int(m.group(1)) if m else None,
        })
    return commits


def detect_plan_docs(repo: Path, subpath: str) -> list[str]:
    base = repo / subpath if subpath else repo
    found = []
    keywords = ("plan", "roadmap", "idea", "known_issue", "todo", "backlog", "finding", "vision")
    for p in sorted(base.rglob("*.md")):
        if any(part in ("node_modules", ".git", "dist", "build") for part in p.parts):
            continue
        name_low = p.name.lower()
        if any(k in name_low for k in keywords):
            found.append(str(p.relative_to(base)))
    return found[:30]


def dump_prompt_index(session_paths: list[Path], commits: list[dict[str, Any]]) -> list[dict[str, Any]]:
    prompts: list[dict[str, Any]] = []
    for s_idx, sp in enumerate(session_paths, 1):
        sid = f"S{s_idx}"
        cur = None
        with sp.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:
                    continue
                if ev.get("type") != "message":
                    continue
                msg = ev.get("message", {})
                role = msg.get("role")
                ts = ev.get("timestamp", "")
                if role == "user":
                    txt = extract_text(msg.get("content", "")).strip()
                    if not txt or txt.startswith("Continue the previous task from the compacted state"):
                        continue
                    # Collapse skill wrapper for snippet/word count
                    m = re.match(r'^<skill\s+name="([^"]+)"[^>]*>.*?</skill>\s*(.*)$', txt, re.S)
                    vis = (f"/skill:{m.group(1)} " + m.group(2).strip()).strip() if m else txt
                    cur = {
                        "sid": sid,
                        "ts": ts,
                        "dt": parse_iso(ts),
                        "words": len(vis.split()),
                        "snippet": re.sub(r"\s+", " ", vis)[:92],
                        "qa_calls": 0,
                        "prs": [],
                    }
                    prompts.append(cur)
                elif role == "toolResult" and msg.get("toolName") == "ask_user_question":
                    if not msg.get("isError") and cur is not None:
                        rtxt = extract_text(msg.get("content", ""))
                        if rtxt.startswith("User has answered"):
                            cur["qa_calls"] += 1

    prompts.sort(key=lambda x: x["dt"])
    for c in commits:
        chosen = None
        for p in prompts:
            if p["dt"] <= c["dt"]:
                chosen = p
            else:
                break
        if chosen is not None and c["pr"]:
            chosen["prs"].append(c["pr"])

    for i, p in enumerate(prompts, 1):
        p["idx"] = i
        p["gap_s"] = 0.0 if i == 1 else (p["dt"] - prompts[i - 2]["dt"]).total_seconds()
    return prompts


def main() -> int:
    ap = argparse.ArgumentParser(description="Discover Pi sessions, git PRs, and planning docs for prompt-timeline.")
    ap.add_argument("--repo", default=".", help="Path to git repository (default: .)")
    ap.add_argument("--subpath", default="", help="Optional subpath inside repo (e.g. extensions/demo-recording)")
    ap.add_argument("--sessions-root", default="~/.pi/agent/sessions", help="Pi sessions root directory")
    ap.add_argument("--prompts", nargs="*", help="Session filenames or paths to print the compact prompt index for")
    ap.add_argument("--json", action="store_true", help="Emit JSON instead of human-readable digest")
    args = ap.parse_args()

    repo = Path(args.repo).expanduser().resolve()
    sessions_root = Path(args.sessions_root).expanduser().resolve()
    prefix = encode_cwd_prefix(repo)

    matching_dirs = []
    if sessions_root.exists():
        for entry in sorted(sessions_root.iterdir()):
            if entry.is_dir() and entry.name.startswith(prefix):
                matching_dirs.append(entry)

    commits = git_commits(repo, args.subpath)

    # Mode 2: compact numbered prompt index for specific sessions
    if args.prompts:
        resolved: list[Path] = []
        for item in args.prompts:
            p = Path(item).expanduser()
            if p.exists():
                resolved.append(p)
                continue
            hit = None
            for d in matching_dirs:
                cand = d / item
                if cand.exists():
                    hit = cand
                    break
                matches = sorted(d.glob(f"*{item}*"))
                if matches:
                    hit = matches[0]
                    break
            if hit:
                resolved.append(hit)
            else:
                print(f"[WARN] Could not resolve session: {item}", file=sys.stderr)

        pindex = dump_prompt_index(resolved, commits)
        if args.json:
            clean = [{k: v for k, v in x.items() if k != "dt"} for x in pindex]
            print(json.dumps({"prompts": clean}, indent=2))
            return 0

        print(f"=== PROMPT INDEX ({len(pindex)} active prompts across {len(resolved)} sessions) ===")
        for p in pindex:
            gap = "START" if p["idx"] == 1 else fmt_gap(p["gap_s"])
            qa = f"Q{p['qa_calls']:2d}" if p["qa_calls"] else "   "
            prs = ",".join(f"#{n}" for n in p["prs"][:4])
            if len(p["prs"]) > 4:
                prs += f"+{len(p['prs'])-4}"
            print(f"#{p['idx']:03d} [{p['ts'][:16]}] {p['sid']} {gap:>9s} {qa} {p['words']:3d}w [{prs:15s}] {p['snippet']}")
        return 0

    # Mode 1: discover sessions, git summary, and candidate docs
    sessions = []
    for d in matching_dirs:
        for jp in sorted(d.glob("*.jsonl")):
            sessions.append(scan_session_file(jp))
    sessions.sort(key=lambda s: s["first_ts"])

    plan_docs = detect_plan_docs(repo, args.subpath)
    try:
        remote = subprocess.check_output(["git", "-C", str(repo), "remote", "get-url", "origin"], text=True).strip()
    except Exception:
        remote = ""

    result = {
        "repo": str(repo),
        "subpath": args.subpath,
        "remote": remote,
        "session_dirs": [str(d) for d in matching_dirs],
        "sessions": sessions,
        "commit_count": len(commits),
        "pr_count": sum(1 for c in commits if c["pr"] is not None),
        "first_commit": commits[0]["ts"] if commits else "",
        "last_commit": commits[-1]["ts"] if commits else "",
        "plan_docs": plan_docs,
    }

    if args.json:
        print(json.dumps(result, indent=2))
        return 0

    print(f"Repository: {repo}" + (f" ({args.subpath})" if args.subpath else ""))
    if remote:
        print(f"Remote:     {remote}")
    print(f"Git log:    {result['commit_count']} commits ({result['pr_count']} PRs)"
          + (f" · {result['first_commit'][:10]} → {result['last_commit'][:10]}" if commits else ""))
    print(f"\n=== SESSIONS ({len(sessions)} across {len(matching_dirs)} dirs) ===")
    for i, s in enumerate(sessions, 1):
        rel_dir = Path(s["dir"]).name.replace(prefix, "").strip("-") or "root"
        print(
            f"{i:2d}. [{rel_dir}] {s['first_ts'][:16]} → {s['last_ts'][:16]} | "
            f"p={s['prompts']:3d} Q={s['qa_calls']:3d} a={s['asst']:4d} t={s['tools']:4d} | "
            f"{s['file']} | {s['first_prompt'][:68]}"
        )
    if plan_docs:
        print(f"\n=== CANDIDATE PLAN / ROADMAP DOCS ({len(plan_docs)}) ===")
        for d in plan_docs:
            print(f"  - {d}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
