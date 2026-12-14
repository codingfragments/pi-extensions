#!/usr/bin/env python3
"""
Build a self-contained HTML Prompt Timeline (+ optional Plan & Open Ideas tab)
and verbatim Markdown archive from Pi session JSONLs and git history.

Usage:
  python3 build.py <path/to/config.json>
"""

from __future__ import annotations

import argparse
import html
import json
import math
import re
import subprocess
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


# ---------------------------------------------------------------------------
# Time & Text Helpers
# ---------------------------------------------------------------------------

def parse_iso(ts: str) -> datetime:
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    return datetime.fromisoformat(ts).astimezone(timezone.utc)


def fmt_duration(seconds: float) -> str:
    s = max(0, int(round(seconds)))
    days, rem = divmod(s, 86400)
    hours, rem = divmod(rem, 3600)
    mins, _ = divmod(rem, 60)
    if days > 0:
        return f"{days}d {hours}h" if mins == 0 else f"{days}d {hours}h {mins}m"
    if hours > 0:
        return f"{hours}h {mins}m" if mins else f"{hours}h"
    return f"{mins}m"


def fmt_gap(seconds: float) -> str:
    if seconds < 60:
        return f"+{int(round(seconds))}s"
    return "+" + fmt_duration(seconds)


def fmt_dt_short(dt: datetime) -> str:
    return dt.strftime("%b %d · %H:%M UTC").replace(" 0", " ")


def fmt_dt_full(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"
        )
    return ""


def split_skill_wrapper(text: str) -> tuple[str | None, str, str]:
    m = re.match(r'^<skill\s+name="([^"]+)"[^>]*>(.*?)</skill>\s*(.*)$', text, re.S)
    if not m:
        return None, text, ""
    skill_name = m.group(1)
    skill_body = m.group(2).strip()
    trailing = m.group(3).strip()
    visible = f"/skill:{skill_name}" + (f"\n\n{trailing}" if trailing else "")
    return skill_name, visible, skill_body


def parse_ask_user_question(args: Any, result_txt: str) -> list[dict[str, str]]:
    """Extract clean {header, question, answer, note} rows from ask_user_question toolCall + toolResult."""
    qs = args.get("questions", []) if isinstance(args, dict) else []
    body = result_txt
    if body.startswith("User has answered your questions:"):
        body = body[len("User has answered your questions:"):].strip()
    body = re.sub(r"\s*You can now continue with the user's answers in mind\.?\s*$", "", body)
    body_clean = re.sub(r"\.\s*selected preview:.*?(?=(?:\.\s*\"|\Z))", "", body, flags=re.S)

    out = []
    for idx, q in enumerate(qs):
        header = str(q.get("header", f"Q{idx + 1}")).strip()
        qtext = str(q.get("question", "")).strip()
        esc_q = re.escape(qtext)
        m = re.search(
            rf'"{esc_q}"="([^"]*)"(?:\.\s*user notes:\s*([^"]*?))?(?=\.\s*"|\.\s*$|$)',
            body_clean,
            flags=re.S,
        )
        if m:
            ans = m.group(1).strip()
            note = (m.group(2) or "").strip()
        else:
            m2 = re.search(r'"[^"]+"="([^"]+)"', body_clean)
            ans = m2.group(1).strip() if m2 else body_clean[:120].strip()
            note = ""
        note = re.sub(r"\.?\s*selected preview:.*$", "", note, flags=re.S).strip()
        out.append({"header": header, "question": qtext, "answer": ans, "note": note})
    return out


# ---------------------------------------------------------------------------
# Follow-up Classification & Auto-Grouping
# ---------------------------------------------------------------------------

GATE_EXACT = {
    "yes", "y", "ye", "yeah", "yep", "yesh", "ok", "okay", "sure", "agree", "agreed",
    "go", "go ahead", "go for it", "yeah go for it", "yes go for it", "yes please",
    "yes go ahead", "start", "continue", "retry", "retry and reconnect", "proceed",
    "do it", "ship it", "lgtm", "looks good", "good", "great", "perfect", "done",
    "thanks", "thank you", "working", "still working", "push", "merge", "push and merge",
    "push merge", "push/merge", "pr and merge", "push and merge both", "merge it",
    "merge both", "push, merge", "plan", "what's next", "whats next", "next", "status",
    "waiting for the pr", "are both now in main", "works, my mistake",
}

GATE_RE = re.compile(
    r"^((yes|y|ye|yeah|yep|yesh|ok|okay|great|sure|cool|nice|all\s+good|i'?m\s+happy|works(\s+for\s+me)?|wiorks(\s+for\s+me)?)[,!.\s]*)?"
    r"(please\s+)?(let'?s\s+)?"
    r"(push|pr|merge|go(\s+(ahead|for\s+it|on|with))?|start|continue|proceed|retry|implement|open\s+the\s+pr|do\s+it|ship)"
    r"(\s*([/,&+.]|\band\b|\bthen\b)\s*.*)?$",
    re.I,
)

NUDGE_RE = re.compile(
    r"^(what'?s\s+(next|the\s+progress|left|after)|status|still\s+working|working|waiting\s+for|"
    r"show(\s+me)?\s+(the\s+)?(next|plan|table|remaining)|list\s+(all|the)\s+(next|remaining|parts)|"
    r"are\s+both|retry|continue\s+please|what\s+to\s+do\s+next)",
    re.I,
)


def classify_turn(p: dict[str, Any]) -> str:
    """Classify a follow-up turn inside a conversation: gate | nudge | answer | skill | follow-up."""
    if p.get("skill_name"):
        return "skill"
    txt = p["visible_text"].strip()
    low = re.sub(r"\s+", " ", txt).lower()
    stripped = low.strip(" .!?,:;)")
    if stripped in GATE_EXACT:
        return "gate"
    if p["words"] <= 15 and not any(k in low for k in ("?", "why", "how ", "explain", "instead", "change", "bug", "error")):
        if GATE_RE.match(low):
            return "gate"
    if p["words"] <= 16 and NUDGE_RE.match(low):
        return "nudge"
    if p.get("prev_asst_question") and p["words"] <= 48 and not txt.endswith("?"):
        return "answer"
    return "follow-up"


def auto_title(text: str, prs: list[dict[str, Any]], fallback_idx: int) -> str:
    raw = re.sub(r"\s+", " ", text.strip())
    if not raw:
        return f"Conversation #{fallback_idx}"
    cleaned = re.sub(
        r"^(ok|okay|great|cool|nice|yes|yeah|yesh|also|hm+|wait|so|well|please)[,.\s:;]+",
        "",
        raw,
        flags=re.I,
    )
    cleaned = re.split(r"[─═]{4,}|❯\s+node\s+|ℹ\s+tests", cleaned)[0].strip() or raw
    sent = re.split(r"(?<=[.!?])\s+|\n", cleaned)[0].strip()
    if len(sent) < 20 and len(cleaned) > len(sent):
        sent = cleaned
    if len(sent) > 86:
        sent = sent[:84].rsplit(" ", 1)[0].rstrip(",;:-") + "…"
    if sent and sent[0].islower() and not sent.startswith("/"):
        sent = sent[0].upper() + sent[1:]
    if len(sent.split()) <= 3 and prs:
        pr_s = ", ".join(f"#{c['pr']}" for c in prs[:3] if c.get("pr"))
        if pr_s:
            return f"{sent} ({pr_s})"
    return sent


def build_conversations(cfg: dict[str, Any], prompts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group prompts into cohesive Conversations using curated config boundaries + auto-grouping for tail."""
    curated_defs = cfg.get("conversations") or []
    boundaries: list[tuple[int, str]] = []

    for cdef in curated_defs:
        title = str(cdef.get("title", "")).strip()
        if "startIdx" in cdef:
            idx = int(cdef["startIdx"])
            if 1 <= idx <= len(prompts):
                boundaries.append((idx, title))
        elif "startTs" in cdef:
            target_dt = parse_iso(cdef["startTs"])
            for p in prompts:
                if p["dt"] >= target_dt:
                    boundaries.append((p["idx"], title))
                    break

    boundaries.sort(key=lambda x: x[0])
    # Deduplicate same startIdx
    dedup: list[tuple[int, str]] = []
    for idx, title in boundaries:
        if not dedup or dedup[-1][0] != idx:
            dedup.append((idx, title))
    boundaries = dedup

    raw_groups: list[tuple[list[dict[str, Any]], str]] = []

    if boundaries:
        # Ensure prompt #1 is included if first boundary > 1
        if boundaries[0][0] > 1:
            boundaries.insert(0, (1, ""))
        for bi, (s_idx, title) in enumerate(boundaries):
            e_idx = boundaries[bi + 1][0] - 1 if bi + 1 < len(boundaries) else len(prompts)
            chunk = [p for p in prompts if s_idx <= p["idx"] <= e_idx]
            if not chunk:
                continue
            # If this is the final curated group and new prompts arrived far later (> 6h gap),
            # auto-group the tail beyond the curated group!
            if bi == len(boundaries) - 1 and len(chunk) > 1:
                split_pos = None
                for k in range(1, len(chunk)):
                    if chunk[k]["gap_s"] >= 6 * 3600 and classify_turn(chunk[k]) == "follow-up" and chunk[k]["words"] >= 10:
                        # Check if curated chunk already finished a deliverable before the gap
                        if any(x["prs"] for x in chunk[:k]):
                            split_pos = k
                            break
                if split_pos is not None:
                    raw_groups.append((chunk[:split_pos], title))
                    for g in auto_group_prompts(chunk[split_pos:]):
                        raw_groups.append((g, ""))
                    continue
            raw_groups.append((chunk, title))
    else:
        for g in auto_group_prompts(prompts):
            raw_groups.append((g, ""))

    # Materialize rich Conversation objects
    t0 = prompts[0]["dt"]
    convs: list[dict[str, Any]] = []
    for c_idx, (ps, curated_title) in enumerate(raw_groups, 1):
        first = ps[0]
        last = ps[-1]
        prs = [c for p in ps for c in p["prs"]]
        qas = [qa for p in ps for qa in p["qa"]]
        models = Counter()
        for p in ps:
            models.update(p["models"])
        primary_model = models.most_common(1)[0][0].split("/")[-1] if models else ""
        sessions = list(dict.fromkeys(p["session_id"] for p in ps))

        followups = []
        for fp in ps[1:]:
            fp["turn_role"] = classify_turn(fp)
            followups.append(fp)

        title = curated_title or auto_title(first["visible_text"], prs, c_idx)
        prev_end = convs[-1]["end_dt"] if convs else None

        convs.append({
            "idx": c_idx,
            "title": title,
            "phase": first["phase"],
            "phase_color": first["phase_color"],
            "phase_title": first["phase_title"],
            "sessions": sessions,
            "start_dt": first["dt"],
            "end_dt": last["dt"],
            "elapsed_s": (first["dt"] - t0).total_seconds(),
            "gap_s": 0.0 if prev_end is None else max(0.0, (first["dt"] - prev_end).total_seconds()),
            "span_s": max(0.0, (last["dt"] - first["dt"]).total_seconds()),
            "prompts": ps,
            "starter": first,
            "followups": followups,
            "prompt_count": len(ps),
            "words": sum(p["words"] for p in ps),
            "chars": sum(p["chars"] for p in ps),
            "asst_turns": sum(p["asst_turns"] for p in ps),
            "tool_calls": sum(p["tool_calls"] for p in ps),
            "compactions": sum(p["compactions_after"] for p in ps),
            "primary_model": primary_model,
            "prs": prs,
            "qas": qas,
        })
    return convs


def auto_group_prompts(prompts: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Automatic conversation grouper for uncurated projects or newly added tail prompts."""
    groups: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cont_re = re.compile(r"^(also|same |and |in addition|less |no,|sorry|wait|hm+|works|still |retry)", re.I)

    for p in prompts:
        role = classify_turn(p)
        start_new = False
        if not cur:
            start_new = True
        elif p["phase"] != cur[0]["phase"] or p["session_id"] != cur[0]["session_id"]:
            start_new = True
        elif role in ("gate", "nudge", "answer", "skill"):
            start_new = False
        elif cont_re.match(p["visible_text"].strip()):
            start_new = False
        else:
            cur_has_pr = any(x["prs"] for x in cur)
            if cur_has_pr or p["gap_s"] >= 2 * 3600:
                start_new = True
        if start_new:
            if cur:
                groups.append(cur)
            cur = [p]
        else:
            cur.append(p)
    if cur:
        groups.append(cur)
    return groups


# ---------------------------------------------------------------------------
# Data Loading
# ---------------------------------------------------------------------------

def derive_repo_url(repo: Path) -> str:
    try:
        raw = subprocess.check_output(
            ["git", "-C", str(repo), "remote", "get-url", "origin"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except Exception:
        return ""
    m = re.match(r"^git@([^:]+):(.+?)(?:\.git)?$", raw)
    if m:
        return f"https://{m.group(1)}/{m.group(2)}"
    if raw.startswith("http"):
        return re.sub(r"\.git$", "", raw)
    return ""


def load_sessions(cfg: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    sessions_dir = Path(cfg["sessionsDir"]).expanduser()
    all_prompts: list[dict[str, Any]] = []
    stats: dict[str, Any] = {
        "raw_user_messages": 0,
        "compaction_resumes": 0,
        "compactions": 0,
        "assistant_turns": 0,
        "tool_calls": 0,
        "qa_calls": 0,
        "qa_decisions": 0,
        "models": Counter(),
        "sessions": [],
    }

    for sdef in cfg["sessions"]:
        path = Path(sdef["file"]).expanduser()
        if not path.is_absolute():
            path = sessions_dir / path
        if not path.exists():
            print(f"[WARN] Session file missing: {path}", file=sys.stderr)
            continue

        session_prompts: list[dict[str, Any]] = []
        s_compactions = 0
        s_asst = 0
        s_tools = 0
        cur_prompt: dict[str, Any] | None = None
        pending_qa_calls: dict[str, Any] = {}
        last_asst_text = ""

        with path.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                etype = ev.get("type")
                if etype == "compaction":
                    s_compactions += 1
                    stats["compactions"] += 1
                    if cur_prompt is not None:
                        cur_prompt["compactions_after"] += 1
                elif etype == "message":
                    msg = ev.get("message", {})
                    role = msg.get("role")
                    ts = ev.get("timestamp", "")
                    if role == "user":
                        raw_txt = extract_text(msg.get("content", "")).strip()
                        if not raw_txt:
                            continue
                        stats["raw_user_messages"] += 1
                        if raw_txt.startswith("Continue the previous task from the compacted state"):
                            stats["compaction_resumes"] += 1
                            continue
                        skill_name, visible_txt, skill_body = split_skill_wrapper(raw_txt)
                        dt = parse_iso(ts)
                        prev_q = "?" in last_asst_text.strip()[-260:] if last_asst_text else False
                        cur_prompt = {
                            "session_id": sdef["id"],
                            "session_label": sdef.get("label", sdef["id"]),
                            "session_uuid": sdef.get("uuid", ""),
                            "ts": ts,
                            "dt": dt,
                            "raw_text": raw_txt,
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
                        }
                        session_prompts.append(cur_prompt)
                    elif role == "assistant":
                        s_asst += 1
                        stats["assistant_turns"] += 1
                        t = extract_text(msg.get("content", "")).strip()
                        if t:
                            last_asst_text = t
                        model = msg.get("model", "")
                        if model:
                            stats["models"][model] += 1
                        t_cnt = 0
                        for c in (msg.get("content") or []):
                            if isinstance(c, dict) and c.get("type") in ("toolCall", "tool_use"):
                                t_cnt += 1
                                if c.get("name") == "ask_user_question":
                                    pending_qa_calls[c.get("id", "")] = c.get("arguments", c.get("input", {}))
                        s_tools += t_cnt
                        stats["tool_calls"] += t_cnt
                        if cur_prompt is not None:
                            cur_prompt["asst_turns"] += 1
                            cur_prompt["tool_calls"] += t_cnt
                            if model:
                                cur_prompt["models"][model] += 1
                    elif role == "toolResult" and msg.get("toolName") == "ask_user_question":
                        if msg.get("isError"):
                            continue
                        rtxt = extract_text(msg.get("content", ""))
                        if rtxt.startswith("User has answered") and cur_prompt is not None:
                            args = pending_qa_calls.get(msg.get("toolCallId", ""), {})
                            parsed_qas = parse_ask_user_question(args, rtxt)
                            if parsed_qas:
                                cur_prompt["qa"].extend(parsed_qas)
                                stats["qa_calls"] += 1
                                stats["qa_decisions"] += len(parsed_qas)

        stats["sessions"].append({
            "id": sdef["id"],
            "label": sdef.get("label", sdef["id"]),
            "uuid": sdef.get("uuid", ""),
            "prompts": len(session_prompts),
            "asst_turns": s_asst,
            "tool_calls": s_tools,
            "compactions": s_compactions,
            "start": session_prompts[0]["ts"] if session_prompts else "",
            "end": session_prompts[-1]["ts"] if session_prompts else "",
        })
        all_prompts.extend(session_prompts)

    all_prompts.sort(key=lambda p: p["dt"])

    phases = cfg.get("phases") or [{
        "id": "p1",
        "tag": "Phase 1",
        "short": "Build",
        "title": "Development Timeline",
        "start": "1970-01-01T00:00:00Z",
        "end": "2099-01-01T00:00:00Z",
        "colorVar": "--p1",
    }]
    cfg["phases"] = phases

    for idx, p in enumerate(all_prompts, 1):
        p["idx"] = idx
        p["gap_s"] = 0.0 if idx == 1 else (p["dt"] - all_prompts[idx - 2]["dt"]).total_seconds()
        assigned = phases[-1]
        for ph in phases:
            if parse_iso(ph["start"]) <= p["dt"] <= parse_iso(ph["end"]):
                assigned = ph
                break
        p["phase"] = assigned["id"]
        p["phase_color"] = assigned.get("colorVar", "--p1")
        p["phase_title"] = assigned["title"]

    return all_prompts, stats


def load_context_summaries(cfg: dict[str, Any]) -> dict[str, Any]:
    prequel_prompts = 0
    prequel_sessions = 0
    prequel_note = ""
    for grp in cfg.get("prequelSessions", []):
        if grp.get("note") and not prequel_note:
            prequel_note = grp["note"]
        d = Path(grp["dir"]).expanduser()
        for fn in grp.get("files", []):
            p = d / fn
            if not p.exists():
                continue
            prequel_sessions += 1
            with p.open("r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue
                    if ev.get("type") == "message" and ev.get("message", {}).get("role") == "user":
                        if extract_text(ev["message"].get("content", "")).strip():
                            prequel_prompts += 1

    dogfood_sessions = 0
    dogfood_tools = 0
    dogfood_projects: Counter = Counter()
    proj_re = re.compile(r'project\s+"([a-zA-Z0-9_-]+)"')
    for dstr in cfg.get("dogfoodingDirs", []):
        d = Path(dstr).expanduser()
        if not d.exists():
            continue
        for p in sorted(d.glob("*.jsonl")):
            tools = 0
            with p.open("r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue
                    if ev.get("type") == "message":
                        msg = ev.get("message", {})
                        txt = extract_text(msg.get("content", ""))
                        for m in proj_re.findall(txt):
                            dogfood_projects[m] += 1
                        if msg.get("role") == "assistant" and isinstance(msg.get("content"), list):
                            tools += sum(1 for c in msg["content"] if isinstance(c, dict) and c.get("type") in ("toolCall", "tool_use"))
            dogfood_sessions += 1
            dogfood_tools += tools

    return {
        "prequel_sessions": prequel_sessions,
        "prequel_prompts": prequel_prompts,
        "prequel_note": prequel_note,
        "dogfood_sessions": dogfood_sessions,
        "dogfood_tools": dogfood_tools,
        "dogfood_projects": [k for k, _ in dogfood_projects.most_common(6)],
    }


def load_git_and_code_stats(cfg: dict[str, Any], prompts: list[dict[str, Any]]) -> dict[str, Any]:
    repo = Path(cfg["repoPath"]).expanduser().resolve()
    sub = cfg.get("extensionSubpath", "").strip("/")
    cmd = ["git", "-C", str(repo), "log", "--reverse", "--format=%H\t%h\t%aI\t%s"]
    if sub:
        cmd.extend(["--", sub])
    try:
        raw_log = subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL)
    except Exception:
        raw_log = ""

    commits = []
    pr_re = re.compile(r"\(#(\d+)\)\s*$")
    for line in raw_log.splitlines():
        if not line.strip():
            continue
        full_sha, short_sha, iso_ts, subj = line.split("\t", 3)
        m = pr_re.search(subj)
        commits.append({
            "sha": full_sha,
            "short_sha": short_sha,
            "dt": parse_iso(iso_ts),
            "ts": iso_ts,
            "subject": subj,
            "pr": int(m.group(1)) if m else None,
        })

    for c in commits:
        chosen = None
        for p in prompts:
            if p["dt"] <= c["dt"]:
                chosen = p
            else:
                break
        if chosen is None and prompts:
            chosen = prompts[0]
        if chosen is not None:
            chosen["prs"].append(c)

    base = repo / sub if sub else repo
    skip_dirs = {"node_modules", ".git", "dist", "build", ".next", "__pycache__", ".venv", "venv"}
    src_exts = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".sh", ".fish", ".css", ".html", ".sql"}
    src_files = src_loc = test_files = test_loc = doc_files = doc_loc = 0

    if base.exists():
        for fp in base.rglob("*"):
            if not fp.is_file() or any(part in skip_dirs for part in fp.parts):
                continue
            rel_parts = [x.lower() for x in fp.relative_to(base).parts]
            suf = fp.suffix.lower()
            try:
                lines = sum(1 for _ in fp.open("r", encoding="utf-8", errors="ignore"))
            except Exception:
                continue
            if suf == ".md":
                doc_files += 1
                doc_loc += lines
            elif "test" in rel_parts or "tests" in rel_parts or ".test." in fp.name or ".spec." in fp.name:
                test_files += 1
                test_loc += lines
            elif suf in src_exts:
                src_files += 1
                src_loc += lines

    try:
        head_sha = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"], text=True).strip()
    except Exception:
        head_sha = "unknown"

    return {
        "commits": commits,
        "commit_count": len(commits),
        "pr_count": sum(1 for c in commits if c["pr"] is not None),
        "first_pr": next((c["pr"] for c in commits if c["pr"]), None),
        "last_pr": next((c["pr"] for c in reversed(commits) if c["pr"]), None),
        "src_files": src_files,
        "src_loc": src_loc,
        "test_files": test_files,
        "test_loc": test_loc,
        "doc_files": doc_files,
        "doc_loc": doc_loc,
        "head_sha": head_sha,
    }


def parse_md_table(section_text: str) -> list[list[str]]:
    rows = []
    for line in section_text.splitlines():
        s = line.strip()
        if not s.startswith("|") or not s.endswith("|"):
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if all(re.match(r"^:?-{2,}:?$", c) for c in cells):
            continue
        rows.append(cells)
    return rows


def load_plan_and_ideas(cfg: dict[str, Any]) -> dict[str, Any] | None:
    pdocs = cfg.get("planDocs")
    if not pdocs:
        return None
    repo = Path(cfg["repoPath"]).expanduser().resolve()
    sub = cfg.get("extensionSubpath", "").strip("/")
    base = repo / sub if sub else repo

    def resolve_doc(key: str) -> Path | None:
        val = pdocs.get(key)
        if not val:
            return None
        p = Path(val).expanduser()
        if not p.is_absolute():
            p = base / p
        return p if p.exists() else None

    plan_items: list[dict[str, str]] = []
    rp_path = resolve_doc("runningPlan")
    if rp_path:
        rp_text = rp_path.read_text(encoding="utf-8")
        # Prefer "## 3." section if present, else first markdown table with >= 5 columns
        s3 = rp_text.find("## 3.")
        s4 = rp_text.find("## 4.", s3) if s3 != -1 else -1
        scope = rp_text[s3:(s4 if s4 != -1 else len(rp_text))] if s3 != -1 else rp_text
        for cells in parse_md_table(scope)[1:]:
            if len(cells) < 5:
                continue
            plan_items.append({
                "num": cells[0],
                "package": cells[1],
                "desc": cells[2],
                "origin": cells[3],
                "status": cells[4].replace("*", "").strip().lower(),
                "days": cells[5] if len(cells) > 5 else "",
            })

    future_ideas: list[dict[str, str]] = []
    deep_dive_title = ""
    deep_dive_md = ""
    fi_path = resolve_doc("futureIdeas")
    if fi_path:
        fi_text = fi_path.read_text(encoding="utf-8")
        m_sub = re.search(r"^##\s+(.+)$", fi_text, flags=re.M)
        if m_sub:
            fi_table_part = fi_text[:m_sub.start()]
            deep_dive_title = m_sub.group(1).strip()
            deep_dive_md = fi_text[m_sub.start():].strip()
        else:
            fi_table_part = fi_text
        for cells in parse_md_table(fi_table_part)[1:]:
            if len(cells) >= 3:
                future_ideas.append({"idea": cells[0], "origin": cells[1], "notes": cells[2]})

    known_issues: list[dict[str, str]] = []
    unverified: list[dict[str, str]] = []
    ki_path = resolve_doc("knownIssues")
    if ki_path:
        ki_text = ki_path.read_text(encoding="utf-8")
        unver_idx = ki_text.find("## Unverified")
        how_idx = ki_text.find("## How to add")
        defects_part = ki_text[:unver_idx] if unver_idx != -1 else ki_text
        unver_part = ki_text[unver_idx:(how_idx if how_idx != -1 else len(ki_text))] if unver_idx != -1 else ""
        for cells in parse_md_table(defects_part)[1:]:
            if len(cells) >= 6:
                known_issues.append({
                    "num": cells[0], "issue": cells[1], "seen": cells[2],
                    "not_known": cells[3], "fix": cells[4], "where": cells[5],
                })
        for cells in parse_md_table(unver_part)[1:]:
            if len(cells) >= 3:
                unverified.append({"what": cells[0], "why": cells[1], "how": cells[2]})

    profiling_runs = pdocs.get("profilingRuns") or []
    if not (plan_items or future_ideas or known_issues or unverified or profiling_runs):
        return None

    return {
        "plan_items": plan_items,
        "future_ideas": future_ideas,
        "deep_dive_title": deep_dive_title,
        "deep_dive_md": deep_dive_md,
        "known_issues": known_issues,
        "unverified": unverified,
        "profiling_runs": profiling_runs,
    }


# ---------------------------------------------------------------------------
# Hygiene / Secret Scanner
# ---------------------------------------------------------------------------

HYGIENE_RULES = [
    ("API key (sk-)", re.compile(r"\bsk-[A-Za-z0-9_-]{18,}\b")),
    ("GitHub PAT", re.compile(r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("Slack token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{12,}\b")),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b")),
    ("Private key block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("Bearer token", re.compile(r"Bearer\s+[A-Za-z0-9._-]{20,}")),
    ("Password/secret assignment", re.compile(r"(password|passwd|secret|api_key)\s*[:=]\s*['\"]?[^\s'\"]{8,}", re.I)),
]


def run_hygiene_scan(prompts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    hits = []
    for p in prompts:
        haystacks = [p["visible_text"]] + [qa.get("note", "") for qa in p.get("qa", [])]
        for htext in haystacks:
            for name, pat in HYGIENE_RULES:
                m = pat.search(htext)
                if m:
                    hits.append({"prompt": p["idx"], "rule": name, "snippet": m.group(0)[:36]})
    return hits


# ---------------------------------------------------------------------------
# Markdown & HTML Formatting Helpers
# ---------------------------------------------------------------------------

def render_inline_md(text: str) -> str:
    parts = re.split(r"(`[^`\n]+`)", text)
    out = []
    for i, part in enumerate(parts):
        if i % 2 == 1:
            out.append(f"<code>{html.escape(part[1:-1])}</code>")
        else:
            esc = html.escape(part)
            esc = re.sub(r"\*\*([^*\n]+)\*\*", r"<strong>\1</strong>", esc)
            esc = re.sub(r"(?<!\w)\*([^*\n]+)\*(?!\w)", r"<em>\1</em>", esc)
            esc = re.sub(r"(?<!\w)_([^_\n]+)_(?!\w)", r"<em>\1</em>", esc)
            esc = re.sub(
                r"\[([^\]]+)\]\((https?://[^)]+)\)",
                r'<a href="\2" target="_blank" rel="noopener">\1</a>',
                esc,
            )
            out.append(esc)
    return "".join(out)


def render_md_cell(text: str, repo_url: str, subpath: str) -> str:
    def repl(m: re.Match) -> str:
        label, href = m.group(1), m.group(2)
        if href.startswith("http"):
            return f"[{label}]({href})"
        if href.startswith("#") or not repo_url:
            return f"**{label}**"
        prefix = f"{subpath}/docs/" if subpath else "docs/"
        return f"[{label}]({repo_url}/blob/main/{prefix}{href.lstrip('./')})"

    return render_inline_md(re.sub(r"\[([^\]]+)\]\(([^)]+)\)", repl, text))


def render_prompt_body(visible_text: str, skill_name: str | None, skill_body: str) -> str:
    blocks: list[str] = []
    in_code = False
    code_buf: list[str] = []
    para_buf: list[str] = []

    def flush_para():
        if not para_buf:
            return
        chunk = "\n".join(para_buf).strip()
        para_buf.clear()
        if not chunk:
            return
        if any(line.startswith(("───", "❯ ", "ℹ ", "✖ ", "✔ ", "╰──", "╭──")) for line in chunk.splitlines()):
            blocks.append(f"<pre><code>{html.escape(chunk)}</code></pre>")
        else:
            blocks.append(f"<p>{'<br>'.join(render_inline_md(l) for l in chunk.splitlines())}</p>")

    for line in visible_text.splitlines():
        if line.strip().startswith("```"):
            if in_code:
                blocks.append(f"<pre><code>{html.escape(chr(10).join(code_buf))}</code></pre>")
                code_buf.clear()
                in_code = False
            else:
                flush_para()
                in_code = True
            continue
        if in_code:
            code_buf.append(line)
        elif not line.strip():
            flush_para()
        else:
            para_buf.append(line)
    if in_code and code_buf:
        blocks.append(f"<pre><code>{html.escape(chr(10).join(code_buf))}</code></pre>")
    flush_para()

    if skill_name and skill_body:
        blocks.append(
            f'<details class="skill-note"><summary>Expanded <code>{html.escape(skill_name)}</code> skill payload ({len(skill_body.split())} words injected by pi)</summary>'
            f'<pre><code>{html.escape(skill_body[:2400])}{"…" if len(skill_body) > 2400 else ""}</code></pre></details>'
        )
    return "\n".join(blocks)


# ---------------------------------------------------------------------------
# Auto Split-Axis SVG Cadence Chart (Conversation-level)
# ---------------------------------------------------------------------------

def build_svg_chart(convs: list[dict[str, Any]], phases: list[dict[str, Any]], gap_days: float = 7.0) -> str:
    W, H = 1040, 214
    X_LEFT, X_RIGHT = 44.0, 1016.0
    Y_TOP, Y_BASE = 34.0, 158.0

    # Partition conversations into waves whenever an idle gap >= gap_days occurs
    waves: list[list[dict[str, Any]]] = []
    cur_wave: list[dict[str, Any]] = []
    for c in convs:
        if cur_wave and (c["start_dt"] - cur_wave[-1]["start_dt"]).total_seconds() >= gap_days * 86400:
            waves.append(cur_wave)
            cur_wave = [c]
        else:
            cur_wave.append(c)
    if cur_wave:
        waves.append(cur_wave)

    break_gap = 34.0
    avail_w = (X_RIGHT - X_LEFT) - break_gap * max(0, len(waves) - 1)
    # Weight wave widths by sqrt(span + count) so short intense waves stay super readable
    weights = []
    for w in waves:
        span_h = max(6.0, (w[-1]["start_dt"] - w[0]["start_dt"]).total_seconds() / 3600.0)
        weights.append(math.sqrt(span_h) * 0.45 + len(w) * 1.1)
    w_sum = sum(weights) or 1.0

    wave_ranges: list[tuple[float, float, list[dict[str, Any]]]] = []
    cursor = X_LEFT
    for w, wt in zip(waves, weights):
        width = max(70.0, avail_w * (wt / w_sum))
        wave_ranges.append((cursor, cursor + width, w))
        cursor += width + break_gap
    # Normalize right edge
    if wave_ranges:
        scale = (X_RIGHT - X_LEFT - break_gap * max(0, len(waves) - 1)) / sum(x1 - x0 for x0, x1, _ in wave_ranges)
        fixed = []
        cursor = X_LEFT
        for x0, x1, w in wave_ranges:
            nw = (x1 - x0) * scale
            fixed.append((cursor, cursor + nw, w))
            cursor += nw + break_gap
        wave_ranges = fixed

    def map_x(dt: datetime) -> float:
        for x0, x1, w in wave_ranges:
            t0, t1 = w[0]["start_dt"].timestamp(), w[-1]["start_dt"].timestamp()
            if t0 - 1 <= dt.timestamp() <= t1 + 1:
                frac = 0.5 if t1 <= t0 else (dt.timestamp() - t0) / (t1 - t0)
                return x0 + frac * (x1 - x0)
        return X_LEFT

    max_w = max((c["words"] for c in convs), default=1)
    def map_y(words: int) -> float:
        norm = math.log1p(words) / math.log1p(max_w)
        return Y_BASE - 10.0 - norm * (Y_BASE - Y_TOP - 16.0)

    parts = [
        f'<svg viewBox="0 0 {W} {H}" class="timeline-svg" role="img" aria-label="Wall-clock timeline of {len(convs)} conversations">'
    ]

    # Phase bars across top
    for p_num, ph in enumerate(phases, 1):
        ph_cs = [c for c in convs if c["phase"] == ph["id"]]
        if not ph_cs:
            continue
        x0 = map_x(ph_cs[0]["start_dt"])
        x1 = map_x(ph_cs[-1]["start_dt"])
        bw = max(16.0, x1 - x0)
        mid = x0 + bw / 2.0
        parts.append(
            f'<rect x="{x0:.1f}" y="8" width="{bw:.1f}" height="6" rx="3" fill="var({ph["colorVar"]})" opacity="0.88"/>'
            f'<text x="{mid:.1f}" y="25" text-anchor="middle" class="svg-phase-lbl">P{p_num}</text>'
        )

    # Wave baselines, ticks & break indicators
    for wi, (x0, x1, w) in enumerate(wave_ranges):
        parts.append(f'<line x1="{x0:.1f}" y1="{Y_BASE:.0f}" x2="{x1:.1f}" y2="{Y_BASE:.0f}" class="svg-baseline"/>')
        # Add 2-4 evenly spaced date ticks per wave
        t0, t1 = w[0]["start_dt"].timestamp(), w[-1]["start_dt"].timestamp()
        ticks = 4 if (x1 - x0) > 360 else (2 if (x1 - x0) > 130 else 1)
        for ti in range(ticks):
            frac = 0.0 if ticks == 1 else ti / (ticks - 1)
            gx = x0 + frac * (x1 - x0)
            gdt = datetime.fromtimestamp(t0 + frac * (t1 - t0), tz=timezone.utc)
            lbl = gdt.strftime("%b %d").replace(" 0", " ")
            anchor = "end" if (wi == len(wave_ranges) - 1 and ti == ticks - 1 and ticks > 1) else "start"
            dx = -3 if anchor == "end" else 3
            if ti > 0 or wi > 0:
                parts.append(f'<line x1="{gx:.1f}" y1="{Y_TOP:.0f}" x2="{gx:.1f}" y2="{Y_BASE:.0f}" class="svg-grid"/>')
            parts.append(f'<text x="{gx + dx:.1f}" y="{Y_BASE + 16:.0f}" text-anchor="{anchor}" class="svg-axis">{lbl}</text>')

        # Break slash before next wave
        if wi + 1 < len(wave_ranges):
            nx0, _, nw = wave_ranges[wi + 1]
            pause_days = int(round((nw[0]["start_dt"] - w[-1]["start_dt"]).total_seconds() / 86400))
            bx = (x1 + nx0) / 2.0
            parts.append(
                f'<rect x="{x1 + 4:.1f}" y="{Y_TOP:.0f}" width="{nx0 - x1 - 8:.1f}" height="{Y_BASE - Y_TOP:.0f}" class="svg-break-band"/>'
                f'<line x1="{bx - 4:.1f}" y1="{Y_BASE - 8:.0f}" x2="{bx + 2:.1f}" y2="{Y_BASE + 8:.0f}" class="svg-break-slash"/>'
                f'<line x1="{bx + 2:.1f}" y1="{Y_BASE - 8:.0f}" x2="{bx + 8:.1f}" y2="{Y_BASE + 8:.0f}" class="svg-break-slash"/>'
                f'<text x="{bx:.1f}" y="{Y_TOP + 60:.0f}" text-anchor="middle" class="svg-break-lbl" transform="rotate(-90 {bx:.1f} {Y_TOP + 60:.0f})">{pause_days}d pause</text>'
            )

    parts.append(f'<text x="36" y="{Y_TOP + 10:.0f}" text-anchor="end" class="svg-axis">long</text>')
    parts.append(f'<text x="36" y="{Y_BASE - 3:.0f}" text-anchor="end" class="svg-axis">short</text>')
    parts.append(
        f'<text x="{X_LEFT:.0f}" y="{H - 12}" class="svg-axis">Start: {fmt_dt_short(convs[0]["start_dt"])} (C01)</text>'
        f'<text x="{X_RIGHT:.0f}" y="{H - 12}" text-anchor="end" class="svg-axis">Latest: {fmt_dt_short(convs[-1]["start_dt"])} (C{convs[-1]["idx"]:02d}) · Click any dot to jump</text>'
    )

    # Conversation stems
    for c in convs:
        x = map_x(c["start_dt"])
        y = map_y(c["words"])
        qa_s = f" · {len(c['qas'])} decisions" if c["qas"] else ""
        pr_s = f" · {len(c['prs'])} PR" + ("s" if len(c["prs"]) != 1 else "") if c["prs"] else ""
        tip = (
            f"C{c['idx']:02d} ({fmt_dt_short(c['start_dt'])}) — {c['title']} · "
            f"{c['prompt_count']} prompts ({c['words']}w){qa_s}{pr_s}"
        )
        esc_tip = html.escape(tip, quote=True)
        r = 5.4 if (len(c["qas"]) >= 5 or len(c["prs"]) >= 4) else 4.2
        parts.append(
            f'<a href="#conv-{c["idx"]:02d}" class="svg-bar-link" data-conv="{c["idx"]}" data-tip="{esc_tip}">'
            f'<title>{esc_tip}</title>'
            f'<rect x="{x - 5:.1f}" y="{Y_TOP:.0f}" width="10" height="{Y_BASE - Y_TOP:.0f}" fill="transparent"/>'
            f'<line x1="{x:.1f}" y1="{Y_BASE:.0f}" x2="{x:.1f}" y2="{y:.1f}" stroke="var({c["phase_color"]})" stroke-width="2.5" stroke-linecap="round" opacity="0.9"/>'
            f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r:.1f}" fill="var({c["phase_color"]})" class="svg-dot"/>'
            f'</a>'
        )
        if c["prs"]:
            parts.append(
                f'<line x1="{x:.1f}" y1="{Y_BASE + 1:.0f}" x2="{x:.1f}" y2="{Y_BASE + 6:.0f}" '
                f'stroke="var({c["phase_color"]})" stroke-width="2" opacity="0.78"/>'
            )

    parts.append("</svg>")
    return "".join(parts)


# ---------------------------------------------------------------------------
# Markdown Export (prompts.md)
# ---------------------------------------------------------------------------

def build_markdown(
    cfg: dict[str, Any],
    convs: list[dict[str, Any]],
    prompts: list[dict[str, Any]],
    stats: dict[str, Any],
    git_stats: dict[str, Any],
    repo_url: str,
) -> str:
    sub = cfg.get("extensionSubpath", "")
    lines = [
        f"# {cfg.get('title', cfg['project'])} — Verbatim Prompt Archive",
        "",
        f"- **Project:** `{cfg['project']}`" + (f" (`{sub}`)" if sub else ""),
    ]
    if repo_url:
        lines.append(f"- **Repository:** {repo_url}")
    lines.extend([
        f"- **Conversations:** {len(convs)} ({len(prompts)} active user prompts; {stats['raw_user_messages']} raw incl. {stats['compaction_resumes']} auto-compaction resumes)",
        f"- **Structured decisions (`ask_user_question`):** {stats['qa_decisions']} answers across {stats['qa_calls']} grill prompts",
        f"- **Wall-clock span:** {fmt_dt_short(prompts[0]['dt'])} → {fmt_dt_short(prompts[-1]['dt'])} ({fmt_duration((prompts[-1]['dt'] - prompts[0]['dt']).total_seconds())})",
        f"- **User words:** {sum(p['words'] for p in prompts):,}",
        f"- **Autonomous work:** {stats['assistant_turns']:,} assistant turns · {stats['tool_calls']:,} tool calls · {git_stats['pr_count']} merged PRs",
        "",
    ])

    cur_phase = None
    for c in convs:
        if c["phase"] != cur_phase:
            cur_phase = c["phase"]
            ph = next(x for x in cfg["phases"] if x["id"] == cur_phase)
            lines.append(f"## {ph['tag']}: {ph['title']}")
            lines.append("")
        pr_str = " · PRs: " + ", ".join(f"#{x['pr']}" for x in c["prs"] if x.get("pr")) if c["prs"] else ""
        qa_str = f" · {len(c['qas'])} decisions" if c["qas"] else ""
        lines.append(f"### C{c['idx']:02d} — {c['title']}")
        lines.append(
            f"*{fmt_dt_full(c['start_dt'])} · Prompts #{c['prompts'][0]['idx']:03d}–#{c['prompts'][-1]['idx']:03d} "
            f"({c['prompt_count']} prompts, {c['words']} words) · → {c['asst_turns']} turns, {c['tool_calls']} tools{qa_str}{pr_str}*"
        )
        lines.append("")
        lines.append(c["starter"]["visible_text"])
        lines.append("")
        if c["qas"]:
            lines.append("**Decisions (`ask_user_question`):**")
            for qa in c["qas"]:
                note_s = f" *(note: {qa['note']})*" if qa["note"] else ""
                lines.append(f"- **{qa['header']}:** {qa['answer']}{note_s}")
            lines.append("")
        if c["followups"]:
            lines.append(f"**Follow-ups & nudges ({len(c['followups'])}):**")
            for fp in c["followups"]:
                lines.append(f"- `#{fp['idx']:03d}` [{fp['turn_role']}, {fmt_dt_short(fp['dt'])}]: {fp['visible_text']}")
            lines.append("")
        lines.append("---")
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Themes (Catppuccin Macchiato/Latte + Graticule Slate)
# ---------------------------------------------------------------------------

THEME_TOKENS = {
    "catppuccin": r"""
:root {
  color-scheme: light dark;
  --color-accent: #1e66f5;
  --color-ground: #eff1f5;
  --color-sunken: #e6e9ef;
  --color-surface: #ffffff;
  --color-band: #f7f8fb;
  --color-text: #1e2030;
  --color-text-soft: #4c4f69;
  --color-muted: #5c5f77;
  --color-secondary: #6c6f85;
  --color-border: #d5d9e3;
  --color-border-strong: #bcc0cc;
  --color-hover: rgba(30, 32, 48, 0.05);
  --color-tint: rgba(30, 102, 245, 0.10);
  --color-code-bg: #e6e9ef;
  --p1: #1e66f5; --p2: #8839ef; --p3: #179299; --p4: #df8e1d; --p5: #40a02b; --p6: #fe640b;
  --status-done: #40a02b; --status-next: #1e66f5; --status-later: #df8e1d; --status-issue: #d20f39;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --color-accent: #8aadf4;
    --color-ground: #1e2030;
    --color-sunken: #181926;
    --color-surface: #24273a;
    --color-band: #2b2f45;
    --color-text: #eef2ff;
    --color-text-soft: #cad3f5;
    --color-muted: #b8c0e0;
    --color-secondary: #a5adcb;
    --color-border: #363a4f;
    --color-border-strong: #494d64;
    --color-hover: rgba(202, 211, 245, 0.07);
    --color-tint: rgba(138, 173, 244, 0.16);
    --color-code-bg: #181926;
    --p1: #8aadf4; --p2: #c6a0f6; --p3: #8bd5ca; --p4: #eed49f; --p5: #a6da95; --p6: #f5a97f;
    --status-done: #a6da95; --status-next: #8aadf4; --status-later: #eed49f; --status-issue: #ed8796;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --color-accent: #8aadf4;
  --color-ground: #1e2030;
  --color-sunken: #181926;
  --color-surface: #24273a;
  --color-band: #2b2f45;
  --color-text: #eef2ff;
  --color-text-soft: #cad3f5;
  --color-muted: #b8c0e0;
  --color-secondary: #a5adcb;
  --color-border: #363a4f;
  --color-border-strong: #494d64;
  --color-hover: rgba(202, 211, 245, 0.07);
  --color-tint: rgba(138, 173, 244, 0.16);
  --color-code-bg: #181926;
  --p1: #8aadf4; --p2: #c6a0f6; --p3: #8bd5ca; --p4: #eed49f; --p5: #a6da95; --p6: #f5a97f;
  --status-done: #a6da95; --status-next: #8aadf4; --status-later: #eed49f; --status-issue: #ed8796;
}
""",
    "slate": r"""
:root {
  color-scheme: light dark;
  --color-accent: #2f6fff;
  --color-ground: #f0f4f8;
  --color-sunken: #e6ecf2;
  --color-surface: #ffffff;
  --color-band: #f8fafd;
  --color-text: #060a0e;
  --color-text-soft: #1f2937;
  --color-muted: #4b5a6a;
  --color-secondary: #6d7c8c;
  --color-border: #dbe2e9;
  --color-border-strong: #ced5dd;
  --color-hover: rgba(18, 23, 27, 0.05);
  --color-tint: rgba(47, 111, 255, 0.09);
  --color-code-bg: #f0f4f8;
  --p1: #2f6fff; --p2: #7c3aed; --p3: #0f766e; --p4: #9a5b13; --p5: #15803d; --p6: #c2410c;
  --status-done: #15803d; --status-next: #2f6fff; --status-later: #9a5b13; --status-issue: #b91c1c;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --color-accent: #5b8eff;
    --color-ground: #12171b;
    --color-sunken: #181c21;
    --color-surface: #1b2025;
    --color-band: #22272d;
    --color-text: #f8fafd;
    --color-text-soft: #dce3eb;
    --color-muted: #b5bfc9;
    --color-secondary: #94a0ad;
    --color-border: #3a4047;
    --color-border-strong: #4a525c;
    --color-hover: rgba(255, 255, 255, 0.06);
    --color-tint: rgba(91, 142, 255, 0.16);
    --color-code-bg: #181c21;
    --p1: #5b8eff; --p2: #a78bfa; --p3: #38c6b2; --p4: #e5a84b; --p5: #4ade80; --p6: #fb923c;
    --status-done: #4ade80; --status-next: #5b8eff; --status-later: #e5a84b; --status-issue: #f87171;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --color-accent: #5b8eff;
  --color-ground: #12171b;
  --color-sunken: #181c21;
  --color-surface: #1b2025;
  --color-band: #22272d;
  --color-text: #f8fafd;
  --color-text-soft: #dce3eb;
  --color-muted: #b5bfc9;
  --color-secondary: #94a0ad;
  --color-border: #3a4047;
  --color-border-strong: #4a525c;
  --color-hover: rgba(255, 255, 255, 0.06);
  --color-tint: rgba(91, 142, 255, 0.16);
  --color-code-bg: #181c21;
  --p1: #5b8eff; --p2: #a78bfa; --p3: #38c6b2; --p4: #e5a84b; --p5: #4ade80; --p6: #fb923c;
  --status-done: #4ade80; --status-next: #5b8eff; --status-later: #e5a84b; --status-issue: #f87171;
}
""",
}

BASE_CSS = r"""
:root {
  --radius-sm: 4px; --radius-md: 7px; --radius-lg: 10px; --radius-full: 9999px;
  --font-heading: "Space Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
  --font-body: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; background: var(--color-ground); color: var(--color-text);
  font: 400 14.5px / 1.6 var(--font-body); -webkit-font-smoothing: antialiased;
}
.topbar {
  position: sticky; top: 0; z-index: 40;
  background: color-mix(in srgb, var(--color-surface) 92%, transparent);
  backdrop-filter: blur(10px); border-bottom: 1px solid var(--color-border);
}
.topbar-inner {
  max-width: 1140px; margin: 0 auto; padding: 0 24px; height: 54px;
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
}
.brand {
  display: inline-flex; align-items: center; gap: 9px;
  font: 700 15px var(--font-heading); letter-spacing: -0.01em;
  color: var(--color-text); text-decoration: none;
}
.brand-dot {
  width: 9px; height: 9px; border-radius: 50%;
  background: var(--color-accent); box-shadow: 0 0 0 3px var(--color-tint);
}
.nav-links { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.nav-link, .theme-btn {
  font: 500 12px var(--font-mono); color: var(--color-muted); text-decoration: none;
  padding: 5px 9px; border-radius: var(--radius-sm); border: 1px solid transparent;
  background: transparent; cursor: pointer; transition: 140ms ease;
}
.nav-link:hover, .theme-btn:hover { color: var(--color-text); background: var(--color-hover); }
.theme-btn { border-color: var(--color-border); background: var(--color-band); }

.page { max-width: 1140px; margin: 0 auto; padding: 26px 24px 88px; }
.hero { margin-bottom: 18px; }
.eyebrow {
  font: 600 11.5px var(--font-mono); text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--color-accent); margin-bottom: 6px;
}
.hero h1 { margin: 0 0 8px; font: 700 28px / 1.2 var(--font-heading); letter-spacing: -0.02em; }
.hero-sub { margin: 0; color: var(--color-muted); max-width: 84ch; font-size: 14.5px; }
.hero-sub code {
  font: 500 12.5px var(--font-mono); background: var(--color-sunken);
  padding: 1px 6px; border-radius: var(--radius-sm); color: var(--color-text);
}

.kpi-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px; margin: 18px 0 14px;
}
.kpi {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-md); padding: 12px 14px;
}
.kpi-val { font: 700 21px / 1.15 var(--font-heading); letter-spacing: -0.02em; }
.kpi-lbl { margin-top: 3px; font: 500 11.5px var(--font-mono); color: var(--color-secondary); }

.context-strip {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 10px; margin-bottom: 18px;
}
.context-card {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-left: 3px solid var(--color-accent); border-radius: var(--radius-md);
  padding: 10px 14px; font-size: 13px; color: var(--color-muted);
}
.context-card strong { color: var(--color-text); font-weight: 600; }
.context-card code {
  font: 500 11.5px var(--font-mono); background: var(--color-code-bg);
  padding: 1px 5px; border-radius: var(--radius-sm); color: var(--color-text);
}

.view-tabs { display: flex; gap: 8px; border-bottom: 1px solid var(--color-border); margin: 4px 0 18px; }
.view-tab {
  appearance: none; display: inline-flex; align-items: center; gap: 8px;
  padding: 10px 16px; background: transparent; border: 0; border-bottom: 2px solid transparent;
  margin-bottom: -1px; color: var(--color-muted); font: 600 14px var(--font-heading);
  cursor: pointer; transition: 140ms ease;
}
.view-tab:hover { color: var(--color-text); }
.view-tab.active { color: var(--color-text); border-bottom-color: var(--color-accent); }
.tab-badge {
  font: 500 11px var(--font-mono); padding: 2px 7px; border-radius: var(--radius-full);
  background: var(--color-band); border: 1px solid var(--color-border); color: var(--color-secondary);
}
.view-tab.active .tab-badge {
  background: var(--color-tint); border-color: color-mix(in srgb, var(--color-accent) 45%, transparent);
  color: var(--color-accent);
}

.chart-panel {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-lg); padding: 14px 16px 10px; margin-bottom: 16px;
}
.chart-head { display: flex; flex-direction: column; gap: 3px; margin-bottom: 6px; }
.chart-title-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.chart-title { font: 600 13px / 1.3 var(--font-heading); }
.chart-legend { font: 500 11px var(--font-mono); color: var(--color-secondary); }
.chart-tip {
  font: 500 12px / 18px var(--font-mono); color: var(--color-muted); height: 18px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.timeline-svg { width: 100%; height: auto; display: block; }
.svg-grid { stroke: var(--color-border); stroke-dasharray: 3 3; stroke-width: 1; }
.svg-baseline { stroke: var(--color-border-strong); stroke-width: 1.2; }
.svg-axis { fill: var(--color-secondary); font: 500 10.5px var(--font-mono); }
.svg-phase-lbl { fill: var(--color-muted); font: 600 10px var(--font-mono); }
.svg-break-band { fill: var(--color-band); opacity: 0.78; }
.svg-break-slash { stroke: var(--color-secondary); stroke-width: 1.3; }
.svg-break-lbl { fill: var(--color-secondary); font: 500 9.5px var(--font-mono); }
.svg-bar-link { cursor: pointer; }
.svg-bar-link:hover .svg-dot { r: 6.8; }

.toolbar {
  position: sticky; top: 54px; z-index: 25;
  background: color-mix(in srgb, var(--color-ground) 93%, transparent);
  backdrop-filter: blur(8px); padding: 10px 0 12px; margin-bottom: 12px;
  border-bottom: 1px solid var(--color-border); display: flex; flex-direction: column; gap: 8px;
}
.toolbar-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.pills { display: flex; flex-wrap: wrap; gap: 6px; }
.pill {
  appearance: none; display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 10px; border-radius: var(--radius-full); border: 1px solid var(--color-border);
  background: var(--color-surface); color: var(--color-muted); font: 500 12px var(--font-mono);
  cursor: pointer; transition: 140ms ease;
}
.pill:hover { color: var(--color-text); border-color: var(--color-border-strong); }
.pill.active { color: var(--color-text); border-color: var(--color-accent); background: var(--color-tint); }
.pill .dot { width: 7px; height: 7px; border-radius: 50%; }
.controls-right { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.search-input {
  width: 250px; height: 31px; padding: 0 10px; border-radius: var(--radius-md);
  border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text);
  font: 400 13px var(--font-body);
}
.search-input:focus { outline: none; border-color: var(--color-accent); }
.select-input, .mode-btn {
  appearance: none; height: 31px; padding: 0 10px; border-radius: var(--radius-md);
  border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text);
  font: 500 12px var(--font-mono); cursor: pointer;
}
.mode-btn:hover, .select-input:hover { background: var(--color-hover); }
.mode-btn.active { border-color: var(--color-accent); background: var(--color-tint); }
.match-status { font: 500 12px var(--font-mono); color: var(--color-secondary); margin: 0 0 12px; }

.phase-divider {
  display: flex; align-items: baseline; flex-wrap: wrap; gap: 10px;
  margin: 28px 0 14px; padding-bottom: 8px; border-bottom: 1px solid var(--color-border);
  scroll-margin-top: 155px;
}
.phase-divider:first-of-type { margin-top: 8px; }
.phase-tag {
  font: 700 11px var(--font-mono); text-transform: uppercase; letter-spacing: 0.05em;
  padding: 2px 8px; border-radius: var(--radius-sm); color: var(--tag-c);
  background: color-mix(in srgb, var(--tag-c) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--tag-c) 34%, transparent);
}
.phase-divider h2 { margin: 0; font: 700 18px / 1.25 var(--font-heading); letter-spacing: -0.01em; }
.phase-span { margin-left: auto; font: 500 12px var(--font-mono); color: var(--color-secondary); }

/* Conversation Cards */
.conv-card {
  display: grid; grid-template-columns: 52px 1fr; gap: 12px;
  margin-bottom: 16px; scroll-margin-top: 162px;
}
.rail { display: flex; flex-direction: column; align-items: center; }
.num-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 48px; height: 28px; border-radius: var(--radius-md);
  font: 700 12px var(--font-mono); text-decoration: none; color: var(--tag-c);
  background: color-mix(in srgb, var(--tag-c) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--tag-c) 36%, transparent); flex-shrink: 0;
}
.num-badge:hover { background: color-mix(in srgb, var(--tag-c) 24%, transparent); }
.rail-line { width: 2px; flex: 1; margin-top: 6px; background: var(--color-border); border-radius: 1px; }

.card {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-lg); overflow: hidden; min-width: 0;
}
.conv-card:target .card { border-color: var(--color-accent); box-shadow: 0 0 0 2px var(--color-tint); }
.card-head { padding: 12px 16px 10px; background: var(--color-band); border-bottom: 1px solid var(--color-border); }
.card-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.card-title { margin: 0; font: 600 15px / 1.35 var(--font-heading); }
.copy-btn {
  appearance: none; flex-shrink: 0; padding: 3px 9px; border-radius: var(--radius-sm);
  border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-muted);
  font: 500 11.5px var(--font-mono); cursor: pointer;
}
.copy-btn:hover { color: var(--color-text); border-color: var(--color-border-strong); }

.meta-row { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.meta-chip {
  font-size: 11.5px; color: var(--color-secondary); background: var(--color-surface);
  border: 1px solid var(--color-border); border-radius: var(--radius-sm);
  padding: 1px 7px; text-decoration: none;
}
.meta-chip.mono { font-family: var(--font-mono); }
.meta-chip.time { font-family: var(--font-mono); color: var(--color-text); font-weight: 500; }
.meta-chip.work { font-family: var(--font-mono); color: var(--color-muted); }
.meta-chip.qa-chip {
  font-family: var(--font-mono); color: var(--p2);
  border-color: color-mix(in srgb, var(--p2) 38%, transparent);
  background: color-mix(in srgb, var(--p2) 10%, transparent);
}
.meta-chip.pr-chip {
  font-family: var(--font-mono); color: var(--status-done);
  border-color: color-mix(in srgb, var(--status-done) 40%, transparent);
  background: color-mix(in srgb, var(--status-done) 10%, transparent);
}
.meta-chip.pr-chip:hover { background: color-mix(in srgb, var(--status-done) 20%, transparent); }

.card-body {
  padding: 14px 18px 16px; color: var(--color-text-soft);
  font-size: 14px; line-height: 1.62; overflow-wrap: anywhere;
}
.starter-label {
  font: 600 10.5px var(--font-mono); text-transform: uppercase; letter-spacing: 0.05em;
  color: var(--color-secondary); margin-bottom: 6px;
}
.card-body p { margin: 0 0 10px; }
.card-body p:last-child { margin-bottom: 0; }
.card-body code {
  font: 500 12.5px var(--font-mono); background: var(--color-code-bg);
  padding: 1px 5px; border-radius: var(--radius-sm); color: var(--color-text);
}
.card-body pre {
  margin: 8px 0 10px; padding: 11px 13px; background: var(--color-code-bg);
  border: 1px solid var(--color-border); border-radius: var(--radius-md);
  overflow-x: auto; font: 400 12px / 1.5 var(--font-mono);
}
.card-body pre code { background: transparent; padding: 0; }
.card-body a { color: var(--color-accent); text-decoration: none; }
.card-body a:hover { text-decoration: underline; }

/* Decisions (ask_user_question) block inside Conversation card */
.qa-box, .thread-box, .skill-note {
  margin-top: 12px; border-radius: var(--radius-md);
  border: 1px solid var(--color-border); background: var(--color-band);
}
.qa-box summary, .thread-box summary, .skill-note summary {
  padding: 8px 12px; cursor: pointer; font: 600 12px var(--font-mono);
  color: var(--color-text); list-style: none; display: flex; align-items: center;
  justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
.qa-box summary::-webkit-details-marker, .thread-box summary::-webkit-details-marker { display: none; }
.summary-hint { font-weight: 400; color: var(--color-secondary); font-size: 11.5px; }
.qa-grid {
  padding: 0 12px 12px; display: grid;
  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 8px;
}
.qa-item {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-sm); padding: 8px 10px; font-size: 12.8px; line-height: 1.45;
}
.qa-header {
  display: inline-block; font: 700 10.5px var(--font-mono); text-transform: uppercase;
  letter-spacing: 0.04em; color: var(--p2); margin-bottom: 3px;
}
.qa-answer { color: var(--color-text); font-weight: 600; }
.qa-note { margin-top: 4px; color: var(--color-muted); font-style: italic; font-size: 12px; }
.qa-q { margin-top: 4px; color: var(--color-secondary); font-size: 11.5px; }

/* Follow-up Thread inside Conversation card */
.thread-list {
  padding: 4px 12px 12px; display: flex; flex-direction: column; gap: 8px;
  border-top: 1px solid var(--color-border);
}
.turn-item {
  background: var(--color-surface); border: 1px solid var(--color-border);
  border-radius: var(--radius-sm); padding: 8px 12px;
}
.turn-item.role-gate, .turn-item.role-nudge { opacity: 0.85; background: color-mix(in srgb, var(--color-surface) 75%, var(--color-band)); }
.turn-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  margin-bottom: 5px; font: 500 11px var(--font-mono); color: var(--color-secondary);
}
.turn-role {
  text-transform: uppercase; letter-spacing: 0.04em; padding: 1px 6px;
  border-radius: var(--radius-sm); border: 1px solid var(--color-border);
  background: var(--color-band); font-weight: 600; font-size: 10px;
}
.turn-role.follow-up { color: var(--color-accent); border-color: color-mix(in srgb, var(--color-accent) 35%, transparent); }
.turn-role.answer { color: var(--p3); border-color: color-mix(in srgb, var(--p3) 35%, transparent); }
.turn-body { font-size: 13.5px; line-height: 1.55; color: var(--color-text-soft); }
.turn-body p { margin: 0 0 6px; }
.turn-body p:last-child { margin-bottom: 0; }

body.compact .card-body { display: none; }
body.compact .card-head { border-bottom: 0; }
body.compact .conv-card { margin-bottom: 8px; }

/* Plan & Open Ideas Tab */
.plan-section { margin-bottom: 28px; }
.plan-section-head {
  display: flex; align-items: baseline; justify-content: space-between;
  flex-wrap: wrap; gap: 8px; margin: 22px 0 12px; padding-bottom: 8px;
  border-bottom: 1px solid var(--color-border);
}
.plan-section-head h2 { margin: 0; font: 700 18px / 1.25 var(--font-heading); }
.plan-section-sub { font: 500 12px var(--font-mono); color: var(--color-secondary); }
.profile-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 12px; margin-bottom: 18px; }
.profile-card { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); padding: 14px 16px; }
.profile-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
.profile-head h3 { margin: 0; font: 700 14.5px var(--font-heading); }
.profile-total { font: 700 13px var(--font-mono); color: var(--color-accent); }
.stack-bar { display: flex; height: 14px; border-radius: var(--radius-full); overflow: hidden; background: var(--color-sunken); margin-bottom: 10px; }
.stack-seg { height: 100%; }
.profile-legend { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px; font-size: 12px; color: var(--color-muted); }
.legend-item { display: flex; align-items: baseline; gap: 6px; }
.legend-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.profile-takeaway { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--color-border); font: 500 12px var(--font-mono); color: var(--color-text-soft); }

.plan-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
.plan-card { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); padding: 13px 16px; }
.plan-card.status-next { border-color: var(--status-next); box-shadow: 0 0 0 1px color-mix(in srgb, var(--status-next) 30%, transparent); }
.plan-card-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
.plan-num { font: 700 12px var(--font-mono); color: var(--color-secondary); background: var(--color-band); border: 1px solid var(--color-border); border-radius: var(--radius-sm); padding: 1px 7px; }
.plan-title { font: 600 14.5px var(--font-heading); color: var(--color-text); }
.status-pill { font: 700 10.5px var(--font-mono); text-transform: uppercase; letter-spacing: 0.05em; padding: 2px 8px; border-radius: var(--radius-full); }
.status-pill.next { color: var(--status-next); background: color-mix(in srgb, var(--status-next) 16%, transparent); border: 1px solid color-mix(in srgb, var(--status-next) 42%, transparent); }
.status-pill.later { color: var(--status-later); background: color-mix(in srgb, var(--status-later) 15%, transparent); border: 1px solid color-mix(in srgb, var(--status-later) 40%, transparent); }
.status-pill.done { color: var(--status-done); background: color-mix(in srgb, var(--status-done) 14%, transparent); border: 1px solid color-mix(in srgb, var(--status-done) 35%, transparent); }
.status-pill.issue { color: var(--status-issue); background: color-mix(in srgb, var(--status-issue) 14%, transparent); border: 1px solid color-mix(in srgb, var(--status-issue) 35%, transparent); }
.plan-meta { margin-left: auto; display: flex; gap: 6px; flex-wrap: wrap; }
.plan-desc { margin: 0; font-size: 13.5px; color: var(--color-text-soft); line-height: 1.58; }
.plan-desc code, .issue-grid code { font: 500 12px var(--font-mono); background: var(--color-code-bg); padding: 1px 5px; border-radius: var(--radius-sm); color: var(--color-text); }
.plan-desc a { color: var(--color-accent); text-decoration: none; }
.plan-desc a:hover { text-decoration: underline; }
.ideas-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; }
.idea-card { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); padding: 13px 15px; display: flex; flex-direction: column; gap: 6px; }
.idea-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.idea-title { font: 600 14px / 1.3 var(--font-heading); color: var(--color-text); }
.idea-origin { font: 500 11px var(--font-mono); color: var(--color-secondary); background: var(--color-band); border: 1px solid var(--color-border); border-radius: var(--radius-sm); padding: 1px 6px; white-space: nowrap; flex-shrink: 0; }
.issue-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
.issue-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--color-border); font-size: 12.8px; color: var(--color-muted); }
.issue-meta-grid strong { color: var(--color-text); display: block; font-size: 11px; font-family: var(--font-mono); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 2px; }
.deep-dive-box { margin-top: 14px; background: var(--color-surface); border: 1px dashed var(--color-border-strong); border-radius: var(--radius-lg); padding: 12px 16px; font-size: 13.5px; color: var(--color-text-soft); }
.deep-dive-box summary { cursor: pointer; font: 600 13.5px var(--font-heading); color: var(--color-text); }
.deep-dive-body { margin-top: 10px; line-height: 1.6; }
.deep-dive-body ul { margin: 6px 0 0; padding-left: 20px; }
.deep-dive-body li { margin-bottom: 6px; }

.hidden { display: none !important; }
footer {
  margin-top: 44px; padding-top: 16px; border-top: 1px solid var(--color-border);
  font: 400 12px var(--font-mono); color: var(--color-secondary);
  display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px;
}
footer a { color: var(--color-accent); text-decoration: none; }
footer a:hover { text-decoration: underline; }

@media (max-width: 700px) {
  .conv-card { grid-template-columns: 1fr; }
  .rail { flex-direction: row; margin-bottom: 4px; }
  .rail-line { display: none; }
  .search-input { width: 100%; }
  .controls-right { width: 100%; }
  .profile-legend, .qa-grid { grid-template-columns: 1fr; }
}
"""


def render_deep_dive_html(md_text: str) -> str:
    lines = [l for l in md_text.splitlines() if not l.startswith("## ")]
    paras, bullets, cur = [], [], []
    for l in lines:
        if l.startswith("- "):
            if cur:
                paras.append(" ".join(cur).strip())
                cur.clear()
            bullets.append(l[2:].strip())
        elif not l.strip():
            if cur:
                paras.append(" ".join(cur).strip())
                cur.clear()
        elif bullets and l.startswith("  "):
            bullets[-1] += " " + l.strip()
        else:
            cur.append(l.strip())
    if cur:
        paras.append(" ".join(cur).strip())
    out = [f"<p>{render_inline_md(p)}</p>" for p in paras]
    if bullets:
        out.append("<ul>" + "".join(f"<li>{render_inline_md(b)}</li>" for b in bullets) + "</ul>")
    return "\n".join(out)


def build_plan_tab_html(cfg: dict[str, Any], plan_data: dict[str, Any], repo_url: str) -> str:
    sub = cfg.get("extensionSubpath", "").strip("/")
    items = plan_data["plan_items"]
    open_items = [x for x in items if x["status"] != "done"]
    done_items = [x for x in items if x["status"] == "done"]
    next_item = next((x for x in open_items if x["status"] == "next"), None)
    done_days = sum(int(x["days"]) for x in done_items if x["days"].isdigit())
    open_days = sum(int(x["days"]) for x in open_items if x["days"].isdigit())

    parts = ['<div class="kpi-grid">']
    if next_item:
        ns = re.sub(r"\*+", "", next_item["package"])[:34]
        parts.append(f'<div class="kpi"><div class="kpi-val">Item {html.escape(next_item["num"])}</div><div class="kpi-lbl">Next up · {html.escape(ns)}</div></div>')
    parts.append(f'<div class="kpi"><div class="kpi-val">{len(open_items)}</div><div class="kpi-lbl">Open plan items (~{open_days}+ eng-days)</div></div>')
    parts.append(f'<div class="kpi"><div class="kpi-val">{len(done_items)}</div><div class="kpi-lbl">Completed packages (~{done_days}d)</div></div>')
    parts.append(f'<div class="kpi"><div class="kpi-val">{len(plan_data["future_ideas"])}</div><div class="kpi-lbl">Future ideas (unscheduled)</div></div>')
    parts.append(f'<div class="kpi"><div class="kpi-val">{len(plan_data["known_issues"])} · {len(plan_data["unverified"])}</div><div class="kpi-lbl">Known issues · Unverified</div></div>')
    parts.append('</div>')

    parts.append(f'''
    <div class="toolbar">
      <div class="toolbar-row">
        <div class="pills" id="plan-pills">
          <button type="button" class="pill active" data-plan-filter="open"><span class="dot" style="background:var(--status-next)"></span>Open &amp; Next ({len(open_items)})</button>
          <button type="button" class="pill" data-plan-filter="all-plan"><span class="dot" style="background:var(--status-done)"></span>All Roadmap ({len(items)})</button>
          <button type="button" class="pill" data-plan-filter="ideas"><span class="dot" style="background:var(--p2)"></span>Future Ideas ({len(plan_data["future_ideas"])})</button>
          <button type="button" class="pill" data-plan-filter="issues"><span class="dot" style="background:var(--status-issue)"></span>Known Issues ({len(plan_data["known_issues"]) + len(plan_data["unverified"])})</button>
        </div>
        <div class="controls-right">
          <input type="search" id="plan-search" class="search-input" placeholder="Filter plan, ideas, issues..." aria-label="Filter plan and ideas">
        </div>
      </div>
    </div>
    ''')

    if plan_data["profiling_runs"]:
        parts.append('<section class="plan-section" data-plan-section="open all-plan">')
        parts.append('<div class="plan-section-head"><h2>Measured Pipeline Wall-Time</h2><span class="plan-section-sub">Profiling evidence driving upcoming parallel work</span></div><div class="profile-grid">')
        for prun in plan_data["profiling_runs"]:
            segs = "".join(
                f'<div class="stack-seg" style="width:{s["pct"]}%;background:{s["color"]}" title="{html.escape(s["name"])}: {html.escape(s["time"])} ({s["pct"]}%)"></div>'
                for s in prun["segments"]
            )
            leg = "".join(
                f'<div class="legend-item"><span class="legend-dot" style="background:{s["color"]}"></span><span><strong>{html.escape(s["name"])}</strong> {html.escape(s["time"])} ({s["pct"]}%)</span></div>'
                for s in prun["segments"]
            )
            parts.append(
                f'<div class="profile-card"><div class="profile-head"><h3>{html.escape(prun["label"])}</h3><span class="profile-total">{html.escape(prun["total"])}</span></div>'
                f'<div class="stack-bar">{segs}</div><div class="profile-legend">{leg}</div>'
                f'<div class="profile-takeaway">{html.escape(prun.get("takeaway", ""))}</div></div>'
            )
        parts.append('</div></section>')

    if open_items:
        parts.append('<section class="plan-section" data-plan-section="open all-plan">')
        parts.append(f'<div class="plan-section-head"><h2>Up Next &amp; Remaining Roadmap</h2><span class="plan-section-sub">{len(open_items)} open items</span></div><div class="plan-grid">')
        for it in open_items:
            st = "next" if it["status"] == "next" else "later"
            stxt = html.escape(f"{it['num']} {it['package']} {it['desc']} {it['origin']} {it['status']}".lower(), quote=True)
            mchips = []
            if it["origin"]:
                mchips.append(f'<span class="meta-chip mono">{html.escape(it["origin"])}</span>')
            if it["days"]:
                mchips.append(f'<span class="meta-chip mono">~{html.escape(it["days"])}d</span>')
            parts.append(
                f'<article class="plan-card status-{st}" data-plan-item="open" data-search="{stxt}">'
                f'<div class="plan-card-head"><span class="plan-num">#{html.escape(it["num"])}</span>'
                f'<span class="plan-title">{render_md_cell(it["package"], repo_url, sub)}</span>'
                f'<span class="status-pill {st}">{html.escape(it["status"])}</span>'
                f'<div class="plan-meta">{"".join(mchips)}</div></div>'
                f'<p class="plan-desc">{render_md_cell(it["desc"], repo_url, sub)}</p></article>'
            )
        parts.append('</div></section>')

    if done_items:
        parts.append('<section class="plan-section hidden" data-plan-section="all-plan">')
        parts.append(f'<div class="plan-section-head"><h2>Completed Work Packages</h2><span class="plan-section-sub">{len(done_items)} shipped (~{done_days} eng-days)</span></div><div class="plan-grid">')
        for it in done_items:
            stxt = html.escape(f"{it['num']} {it['package']} {it['desc']} {it['origin']} done".lower(), quote=True)
            mchips = [f'<span class="meta-chip mono">{html.escape(it["origin"])}</span>'] if it["origin"] else []
            if it["days"]:
                mchips.append(f'<span class="meta-chip mono">{html.escape(it["days"])}d</span>')
            parts.append(
                f'<article class="plan-card status-done" data-plan-item="done" data-search="{stxt}">'
                f'<div class="plan-card-head"><span class="plan-num">#{html.escape(it["num"])}</span>'
                f'<span class="plan-title">{render_md_cell(it["package"], repo_url, sub)}</span>'
                f'<span class="status-pill done">done</span><div class="plan-meta">{"".join(mchips)}</div></div>'
                f'<p class="plan-desc">{render_md_cell(it["desc"], repo_url, sub)}</p></article>'
            )
        parts.append('</div></section>')

    if plan_data["future_ideas"]:
        parts.append('<section class="plan-section" data-plan-section="open ideas">')
        parts.append(f'<div class="plan-section-head"><h2>Open Ideas &amp; Long Tail (Not Scheduled)</h2><span class="plan-section-sub">{len(plan_data["future_ideas"])} ideas</span></div><div class="ideas-grid">')
        for idea in plan_data["future_ideas"]:
            stxt = html.escape(f"{idea['idea']} {idea['origin']} {idea['notes']}".lower(), quote=True)
            parts.append(
                f'<article class="idea-card" data-plan-item="idea" data-search="{stxt}">'
                f'<div class="idea-head"><div class="idea-title">{render_md_cell(idea["idea"], repo_url, sub)}</div>'
                f'<span class="idea-origin">{html.escape(idea["origin"])}</span></div>'
                f'<p class="plan-desc">{render_md_cell(idea["notes"], repo_url, sub)}</p></article>'
            )
        parts.append('</div>')
        if plan_data["deep_dive_md"]:
            parts.append(
                f'<details class="deep-dive-box"><summary>Deep dive: {html.escape(plan_data["deep_dive_title"])}</summary>'
                f'<div class="deep-dive-body">{render_deep_dive_html(plan_data["deep_dive_md"])}</div></details>'
            )
        parts.append('</section>')

    if plan_data["known_issues"] or plan_data["unverified"]:
        parts.append('<section class="plan-section" data-plan-section="open issues">')
        parts.append(f'<div class="plan-section-head"><h2>Known Issues &amp; Unverified Areas</h2><span class="plan-section-sub">{len(plan_data["known_issues"])} issues · {len(plan_data["unverified"])} unverified</span></div><div class="issue-grid">')
        for ki in plan_data["known_issues"]:
            stxt = html.escape(f"{ki['issue']} {ki['seen']} {ki['fix']} {ki['where']}".lower(), quote=True)
            parts.append(
                f'<article class="plan-card" data-plan-item="issue" data-search="{stxt}">'
                f'<div class="plan-card-head"><span class="plan-num">KI-{html.escape(ki["num"])}</span>'
                f'<span class="plan-title">{render_md_cell(ki["issue"], repo_url, sub)}</span>'
                f'<span class="status-pill issue">known issue</span>'
                f'<div class="plan-meta"><span class="meta-chip mono">{render_inline_md(ki["where"])}</span></div></div>'
                f'<div class="issue-meta-grid">'
                f'<div><strong>Seen</strong>{render_md_cell(ki["seen"], repo_url, sub)}</div>'
                f'<div><strong>Not known</strong>{render_md_cell(ki["not_known"], repo_url, sub)}</div>'
                f'<div><strong>Fix when it matters</strong>{render_md_cell(ki["fix"], repo_url, sub)}</div>'
                f'</div></article>'
            )
        for uv in plan_data["unverified"]:
            stxt = html.escape(f"{uv['what']} {uv['why']} {uv['how']} unverified".lower(), quote=True)
            parts.append(
                f'<article class="plan-card" data-plan-item="issue" data-search="{stxt}">'
                f'<div class="plan-card-head"><span class="plan-title">{render_md_cell(uv["what"], repo_url, sub)}</span>'
                f'<span class="status-pill later">unverified</span></div>'
                f'<div class="issue-meta-grid">'
                f'<div><strong>Why unverified</strong>{render_md_cell(uv["why"], repo_url, sub)}</div>'
                f'<div><strong>How to check</strong>{render_md_cell(uv["how"], repo_url, sub)}</div>'
                f'</div></article>'
            )
        parts.append('</div></section>')

    return "\n".join(parts)


def build_html(
    cfg: dict[str, Any],
    convs: list[dict[str, Any]],
    prompts: list[dict[str, Any]],
    stats: dict[str, Any],
    ctx_summary: dict[str, Any],
    git_stats: dict[str, Any],
    plan_data: dict[str, Any] | None,
    repo_url: str,
) -> str:
    theme_name = cfg.get("theme", "catppuccin")
    theme_css = THEME_TOKENS.get(theme_name, THEME_TOKENS["catppuccin"]) + BASE_CSS
    theme_dark_lbl = "Macchiato" if theme_name == "catppuccin" else "Dark"
    theme_light_lbl = "Latte" if theme_name == "catppuccin" else "Light"

    sub = cfg.get("extensionSubpath", "").strip("/")
    md_filename = cfg.get("publish", {}).get("mdFilename", "prompts.md")
    total_convs = len(convs)
    total_prompts = len(prompts)
    total_words = sum(p["words"] for p in prompts)
    total_chars = sum(p["chars"] for p in prompts)
    span_str = fmt_duration((prompts[-1]["dt"] - prompts[0]["dt"]).total_seconds())
    span_dates = (
        f"{prompts[0]['dt'].strftime('%b %d').replace(' 0', ' ')} – "
        f"{prompts[-1]['dt'].strftime('%b %d').replace(' 0', ' ')}"
    )
    total_loc = git_stats["src_loc"] + git_stats["test_loc"] + git_stats["doc_loc"]

    svg_html = build_svg_chart(convs, cfg["phases"])

    # Phase pills
    phase_pills = [
        f'<button type="button" class="pill active" data-phase="all"><span class="dot" style="background:var(--color-accent)"></span>All ({total_convs})</button>'
    ]
    for ph in cfg["phases"]:
        cnt = sum(1 for c in convs if c["phase"] == ph["id"])
        if cnt:
            phase_pills.append(
                f'<button type="button" class="pill" data-phase="{ph["id"]}"><span class="dot" style="background:var({ph["colorVar"]})"></span>{html.escape(ph["tag"])} · {html.escape(ph["short"])} ({cnt})</button>'
            )

    # Conversation cards
    timeline_parts: list[str] = []
    cur_phase = None
    for c in convs:
        if c["phase"] != cur_phase:
            cur_phase = c["phase"]
            ph = next(x for x in cfg["phases"] if x["id"] == cur_phase)
            ph_cs = [x for x in convs if x["phase"] == cur_phase]
            ph_prs = sum(len(x["prs"]) for x in ph_cs)
            ph_qas = sum(len(x["qas"]) for x in ph_cs)
            d0 = ph_cs[0]["start_dt"].strftime("%b %d").replace(" 0", " ")
            d1 = ph_cs[-1]["end_dt"].strftime("%b %d, %Y").replace(" 0", " ")
            date_span = d1 if d0 == ph_cs[-1]["end_dt"].strftime("%b %d").replace(" 0", " ") else f"{d0}–{d1}"
            qa_part = f" · {ph_qas} decisions" if ph_qas else ""
            pr_part = f" · {ph_prs} PRs" if ph_prs else ""
            timeline_parts.append(
                f'<div class="phase-divider" data-phase-group="{ph["id"]}" id="phase-{ph["id"]}">'
                f'<span class="phase-tag" style="--tag-c:var({ph["colorVar"]})">{html.escape(ph["tag"])}</span>'
                f'<h2>{html.escape(ph["title"])}</h2>'
                f'<span class="phase-span">{date_span} · C{ph_cs[0]["idx"]:02d}–C{ph_cs[-1]["idx"]:02d}{qa_part}{pr_part}</span>'
                f'</div>'
            )

        pr_chips = []
        pr_nums = []
        for cm in c["prs"]:
            if cm.get("pr"):
                pr_nums.append(f"#{cm['pr']}")
                if repo_url:
                    pr_chips.append(
                        f'<a class="meta-chip pr-chip" href="{repo_url}/pull/{cm["pr"]}" target="_blank" rel="noopener" '
                        f'title="{html.escape(cm["subject"], quote=True)}">PR #{cm["pr"]}</a>'
                    )
                else:
                    pr_chips.append(f'<span class="meta-chip pr-chip" title="{html.escape(cm["subject"], quote=True)}">PR #{cm["pr"]}</span>')

        # Build comprehensive search index (starter + follow-ups + Q&A decisions + PRs)
        qa_search = " ".join(f"{q['header']} {q['question']} {q['answer']} {q['note']}" for q in c["qas"])
        fu_search = " ".join(fp["visible_text"] for fp in c["followups"])
        search_blob = (
            f"c{c['idx']:02d} #{c['starter']['idx']:03d} {c['title']} {c['starter']['visible_text']} "
            f"{fu_search} {qa_search} {c['phase_title']} {' '.join(c['sessions'])} {' '.join(pr_nums)}"
        ).lower()
        esc_search = html.escape(search_blob, quote=True)

        gap_chip = "Start" if c["idx"] == 1 else fmt_gap(c["gap_s"])
        span_chip = f'<span class="meta-chip mono" title="Conversation wall-clock span">span {fmt_duration(c["span_s"])}</span>' if c["span_s"] >= 120 else ""
        qa_chip = f'<span class="meta-chip qa-chip">{len(c["qas"])} decision{"s" if len(c["qas"]) != 1 else ""}</span>' if c["qas"] else ""
        model_chip = f'<span class="meta-chip mono">{html.escape(c["primary_model"])}</span>' if c["primary_model"] else ""
        comp_note = f" · {c['compactions']} compact" if c["compactions"] else ""
        work_chip = (
            f'<span class="meta-chip work" title="Autonomous activity across conversation">'
            f'→ {c["asst_turns"]} turns · {c["tool_calls"]} tools{comp_note}</span>'
            if (c["asst_turns"] or c["tool_calls"]) else ""
        )
        turns_lbl = f"{c['prompt_count']} prompt" + ("s" if c["prompt_count"] != 1 else "")

        # Starter prompt body
        starter = c["starter"]
        starter_html = render_prompt_body(starter["visible_text"], starter["skill_name"], starter["skill_body"])
        starter_tag = (
            f'<div class="starter-label">Starting prompt · #{starter["idx"]:03d} ({starter["words"]}w)</div>'
            if (c["followups"] or c["qas"]) else ""
        )

        # Decisions (ask_user_question) block
        qa_html = ""
        if c["qas"]:
            top_headers = ", ".join(q["header"] for q in c["qas"][:5])
            if len(c["qas"]) > 5:
                top_headers += f" +{len(c['qas']) - 5} more"
            open_attr = " open" if len(c["qas"]) <= 3 else ""
            qa_items = []
            for q in c["qas"]:
                note_h = f'<div class="qa-note">Note: {render_inline_md(q["note"])}</div>' if q["note"] else ""
                q_h = f'<div class="qa-q">{html.escape(q["question"])}</div>' if q["question"] else ""
                qa_items.append(
                    f'<div class="qa-item">'
                    f'<div class="qa-header">{html.escape(q["header"])}</div>'
                    f'<div class="qa-answer">{render_inline_md(q["answer"])}</div>'
                    f'{note_h}{q_h}</div>'
                )
            qa_html = (
                f'<details class="qa-box"{open_attr}>'
                f'<summary><span>Decisions via ask_user_question ({len(c["qas"])})</span>'
                f'<span class="summary-hint">{html.escape(top_headers)}</span></summary>'
                f'<div class="qa-grid">{"".join(qa_items)}</div></details>'
            )

        # Follow-ups / answers / nudges thread
        fu_html = ""
        if c["followups"]:
            role_counts = Counter(fp["turn_role"] for fp in c["followups"])
            rc_parts = [f"{cnt} {role}{'s' if cnt != 1 else ''}" for role, cnt in role_counts.most_common()]
            fu_words = sum(fp["words"] for fp in c["followups"])
            fu_items = []
            for fp in c["followups"]:
                fbody = render_prompt_body(fp["visible_text"], fp["skill_name"], fp["skill_body"])
                fu_items.append(
                    f'<div class="turn-item role-{fp["turn_role"]}">'
                    f'<div class="turn-head">'
                    f'<span>#{fp["idx"]:03d}</span>'
                    f'<span class="turn-role {fp["turn_role"]}">{fp["turn_role"]}</span>'
                    f'<span>{fmt_dt_short(fp["dt"])}</span>'
                    f'<span>{fp["words"]}w</span>'
                    f'</div><div class="turn-body">{fbody}</div></div>'
                )
            fu_html = (
                f'<details class="thread-box">'
                f'<summary><span>+{len(c["followups"])} follow-ups, answers &amp; nudges ({fu_words}w)</span>'
                f'<span class="summary-hint">{", ".join(rc_parts)}</span></summary>'
                f'<div class="thread-list">{"".join(fu_items)}</div></details>'
            )

        timeline_parts.append(
            f'<article class="conv-card" id="conv-{c["idx"]:02d}" data-phase="{c["phase"]}" '
            f'data-sessions="{",".join(c["sessions"])}" data-search="{esc_search}">'
            f'<div class="rail">'
            f'<a class="num-badge" href="#conv-{c["idx"]:02d}" style="--tag-c:var({c["phase_color"]})">C{c["idx"]:02d}</a>'
            f'<div class="rail-line"></div>'
            f'</div>'
            f'<div class="card">'
            f'<header class="card-head">'
            f'<div class="card-title-row">'
            f'<h3 class="card-title">{html.escape(c["title"])}</h3>'
            f'<button type="button" class="copy-btn" data-copy-idx="{c["idx"]}" title="Copy starting prompt">Copy</button>'
            f'</div>'
            f'<div class="meta-row">'
            f'<span class="meta-chip time" title="{fmt_dt_full(c["start_dt"])}">{fmt_dt_short(c["start_dt"])}</span>'
            f'<span class="meta-chip mono">T+{fmt_duration(c["elapsed_s"])}</span>'
            f'<span class="meta-chip mono">{gap_chip}</span>'
            f'{span_chip}'
            f'<span class="meta-chip mono">{turns_lbl} · {c["words"]}w</span>'
            f'<span class="meta-chip mono">{"+".join(c["sessions"])}</span>'
            f'{model_chip}{qa_chip}{work_chip}{"".join(pr_chips)}'
            f'</div></header>'
            f'<div class="card-body">{starter_tag}{starter_html}{qa_html}{fu_html}</div>'
            f'</div></article>'
        )

    # Context strip (only when prequel or dogfooding data exists)
    ctx_cards = []
    if ctx_summary["prequel_sessions"]:
        note = ctx_summary["prequel_note"] or (
            f"{ctx_summary['prequel_sessions']} earlier exploratory sessions ({ctx_summary['prequel_prompts']} prompts) preceded a clean restart before C01."
        )
        ctx_cards.append(f'<div class="context-card"><strong>Prequel · Clean Restart:</strong> {render_inline_md(note)}</div>')
    if ctx_summary["dogfood_sessions"]:
        projs = ", ".join(f"<code>{html.escape(x)}</code>" for x in ctx_summary["dogfood_projects"])
        proj_part = f" ({projs})" if projs else ""
        ctx_cards.append(
            f'<div class="context-card"><strong>Dogfooding Runs:</strong> Outside the core build sessions, '
            f'{ctx_summary["dogfood_sessions"]} real run sessions ({ctx_summary["dogfood_tools"]:,} tool calls) tested live apps{proj_part}.</div>'
        )
    context_strip_html = f'<div class="context-strip">{"".join(ctx_cards)}</div>' if ctx_cards else ""

    # Optional Tab 2
    tabs_html = ""
    plan_div_html = ""
    if plan_data:
        open_plan_count = sum(1 for x in plan_data["plan_items"] if x["status"] != "done")
        tabs_html = f'''
        <div class="view-tabs" role="tablist" aria-label="Report views">
          <button type="button" class="view-tab active" role="tab" aria-selected="true" data-tab="timeline">
            Prompt Timeline <span class="tab-badge">{total_convs} conversations · {total_prompts} prompts</span>
          </button>
          <button type="button" class="view-tab" role="tab" aria-selected="false" data-tab="plan">
            Plan &amp; Open Ideas <span class="tab-badge">{open_plan_count} open · {len(plan_data["future_ideas"])} ideas · {len(plan_data["known_issues"])} issues</span>
          </button>
        </div>
        '''
        plan_div_html = f'<div id="tab-plan" class="hidden">{build_plan_tab_html(cfg, plan_data, repo_url)}</div>'

    # Session filter options
    sess_opts = [f'<option value="all">All sessions ({len(stats["sessions"])})</option>']
    for s in stats["sessions"]:
        sess_opts.append(f'<option value="{html.escape(s["id"])}">{html.escape(s["id"])} · {html.escape(s["label"])} ({s["prompts"]})</option>')

    nav_links = []
    if repo_url:
        tree_url = f"{repo_url}/tree/main/{sub}" if sub else repo_url
        readme_url = f"{repo_url}/blob/main/{sub}/README.md" if sub else f"{repo_url}/blob/main/README.md"
        nav_links.append(f'<a class="nav-link" href="{tree_url}" target="_blank" rel="noopener">GitHub</a>')
        nav_links.append(f'<a class="nav-link" href="{readme_url}" target="_blank" rel="noopener">README</a>')
    nav_links.append(f'<a class="nav-link" href="./{html.escape(md_filename)}" download="{html.escape(cfg["project"])}-prompts.md">Raw .md</a>')
    nav_links.append('<button type="button" class="theme-btn" id="theme-btn" title="Switch light/dark theme">Theme: Auto</button>')

    raw_prompts_json = json.dumps(
        {str(c["idx"]): c["starter"]["visible_text"] for c in convs},
        ensure_ascii=True,
    ).replace("</", "<\\/")

    eyebrow = cfg.get("eyebrow") or f"Session Prompt Archive · Pi ({sub or cfg['project']})"
    hero_sub = cfg.get("heroSummary") or (
        f"Complete verbatim build chronicle compressed into <strong>{total_convs} conversations</strong> "
        f"({total_prompts} user prompts &amp; {stats['qa_decisions']} structured <code>ask_user_question</code> decisions) "
        f"across {len(stats['sessions'])} <code>pi</code> sessions — every starting prompt, follow-up nudge, Q&amp;A decision, and merged PR attributed in order."
    )
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    models_top = ", ".join(f"{m.split('/')[-1]} ({cnt:,})" for m, cnt in stats["models"].most_common(4))
    loc_kpi = f"{total_loc // 1000}K LOC" if total_loc >= 1000 else f"{total_loc} LOC"
    pr_kpi = f"{git_stats['pr_count']} PRs · {loc_kpi}" if git_stats["pr_count"] else f"{git_stats['commit_count']} commits · {loc_kpi}"
    brand_title = cfg.get("brandTitle") or f"{cfg['project']} · Prompt Timeline"

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(cfg.get("title", cfg["project"]))} ({total_convs} Conversations · {total_prompts} Prompts)</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%231e2030'/%3E%3Ccircle cx='16' cy='16' r='7' fill='%238aadf4'/%3E%3C/svg%3E">
<style>{theme_css}</style>
</head>
<body>

<header class="topbar">
  <div class="topbar-inner">
    <a class="brand" href="#top"><span class="brand-dot"></span>{html.escape(brand_title)}</a>
    <nav class="nav-links">{"".join(nav_links)}</nav>
  </div>
</header>

<main class="page" id="top">
  <section class="hero">
    <div class="eyebrow">{html.escape(eyebrow)}</div>
    <h1>{total_convs} Conversations That Built {html.escape(cfg.get("displayName", cfg["project"]))}</h1>
    <p class="hero-sub">{hero_sub}</p>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-val">{total_convs}</div>
        <div class="kpi-lbl">Conversations ({total_prompts} prompts · {stats["raw_user_messages"]} raw)</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">{stats["qa_decisions"]}</div>
        <div class="kpi-lbl">ask_user_question decisions ({stats["qa_calls"]} grills)</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">{span_str}</div>
        <div class="kpi-lbl">Wall-clock span ({span_dates})</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">{total_words:,}</div>
        <div class="kpi-lbl">User words ({total_chars:,} chars)</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">{stats["tool_calls"]:,}</div>
        <div class="kpi-lbl">Tool calls ({stats["assistant_turns"]:,} turns · {stats["compactions"]} compacts)</div>
      </div>
      <div class="kpi">
        <div class="kpi-val">{pr_kpi}</div>
        <div class="kpi-lbl">{git_stats["src_loc"] // 1000}K src · {git_stats["test_loc"] // 1000}K test · {git_stats["doc_loc"] // 1000}K docs</div>
      </div>
    </div>
    {context_strip_html}
  </section>

  {tabs_html}

  <div id="tab-timeline">
    <section class="chart-panel">
      <div class="chart-head">
        <div class="chart-title-row">
          <div class="chart-title">Wall-Clock Conversation Cadence (Stem Height = Log Words · Baseline Ticks = Merged PRs)</div>
          <div class="chart-legend">Auto split-axis across multi-day pauses</div>
        </div>
        <div class="chart-tip" id="chart-tip">Hover a dot for details · click to jump to conversation</div>
      </div>
      {svg_html}
    </section>

    <div class="toolbar">
      <div class="toolbar-row">
        <div class="pills" id="phase-pills">{"".join(phase_pills)}</div>
      </div>
      <div class="toolbar-row">
        <div class="controls-right">
          <button type="button" id="threads-btn" class="mode-btn">Expand all threads</button>
          <button type="button" id="qa-btn" class="mode-btn">Expand all decisions</button>
          <select id="session-select" class="select-input" aria-label="Filter by session">{"".join(sess_opts)}</select>
        </div>
        <div class="controls-right">
          <input type="search" id="search-box" class="search-input" placeholder="Search conversations, Q&amp;As, #PR..." aria-label="Filter conversations">
          <button type="button" id="compact-btn" class="mode-btn">Compact view</button>
        </div>
      </div>
    </div>
    <p class="match-status" id="match-status"></p>

    <section class="timeline" id="timeline">{"".join(timeline_parts)}</section>
  </div>

  {plan_div_html}

  <footer>
    <span>Generated {generated_at} · head <code>{git_stats["head_sha"]}</code> · models: {html.escape(models_top)}</span>
    <span><a href="./{html.escape(md_filename)}" download="{html.escape(cfg["project"])}-prompts.md">Download raw {html.escape(md_filename)}</a></span>
  </footer>
</main>

<script>
(() => {{
  const RAW_PROMPTS = {raw_prompts_json};
  const THEME_KEY = 'prompt-timeline-theme-{html.escape(cfg["project"])}';
  const themeBtn = document.getElementById('theme-btn');
  const THEME_MODES = ['auto', 'dark', 'light'];
  const THEME_LABELS = {{ auto: 'Theme: Auto', dark: 'Theme: {theme_dark_lbl}', light: 'Theme: {theme_light_lbl}' }};
  let themeMode = localStorage.getItem(THEME_KEY) || 'auto';
  function applyTheme() {{
    if (themeMode === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', themeMode);
    themeBtn.textContent = THEME_LABELS[themeMode] || 'Theme: Auto';
  }}
  applyTheme();
  themeBtn.addEventListener('click', () => {{
    themeMode = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
    localStorage.setItem(THEME_KEY, themeMode);
    applyTheme();
  }});

  // Top-level tabs (if Plan tab exists)
  const viewTabs = Array.from(document.querySelectorAll('.view-tab'));
  const tabTimeline = document.getElementById('tab-timeline');
  const tabPlan = document.getElementById('tab-plan');
  if (viewTabs.length && tabPlan) {{
    function activateTab(name, updateHash = false) {{
      viewTabs.forEach(t => {{
        const on = t.dataset.tab === name;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
      }});
      tabTimeline.classList.toggle('hidden', name !== 'timeline');
      tabPlan.classList.toggle('hidden', name !== 'plan');
      if (updateHash) history.replaceState(null, '', name === 'plan' ? '#plan' : '#top');
    }}
    viewTabs.forEach(t => t.addEventListener('click', () => activateTab(t.dataset.tab, true)));
    if (location.hash === '#plan') activateTab('plan', false);
  }}

  // Conversation timeline filters
  const pills = Array.from(document.querySelectorAll('#phase-pills .pill'));
  const cards = Array.from(document.querySelectorAll('.conv-card'));
  const dividers = Array.from(document.querySelectorAll('.phase-divider'));
  const searchBox = document.getElementById('search-box');
  const sessionSelect = document.getElementById('session-select');
  const threadsBtn = document.getElementById('threads-btn');
  const qaBtn = document.getElementById('qa-btn');
  const compactBtn = document.getElementById('compact-btn');
  const matchStatus = document.getElementById('match-status');
  const chartTip = document.getElementById('chart-tip');

  let activePhase = 'all';
  let threadsOpen = false;
  let qaOpen = false;

  function applyFilters() {{
    const q = (searchBox.value || '').trim().toLowerCase();
    const sess = sessionSelect.value || 'all';
    let visible = 0;
    const visiblePhases = new Set();

    for (const card of cards) {{
      const pMatch = activePhase === 'all' || card.dataset.phase === activePhase;
      const sList = (card.dataset.sessions || '').split(',');
      const sMatch = sess === 'all' || sList.includes(sess);
      const qMatch = !q || (card.dataset.search || '').includes(q);
      const show = pMatch && sMatch && qMatch;
      card.classList.toggle('hidden', !show);
      if (show) {{
        visible++;
        visiblePhases.add(card.dataset.phase);
        if (q) {{
          card.querySelectorAll('.thread-box, .qa-box').forEach(d => {{
            if ((d.textContent || '').toLowerCase().includes(q)) d.open = true;
          }});
        }}
      }}
    }}
    for (const div of dividers) {{
      div.classList.toggle('hidden', !visiblePhases.has(div.dataset.phaseGroup));
    }}
    if (q || activePhase !== 'all' || sess !== 'all') {{
      matchStatus.style.display = 'block';
      matchStatus.textContent = `Showing ${{visible}} of ${{cards.length}} conversations`;
    }} else {{
      matchStatus.style.display = 'none';
    }}
  }}

  pills.forEach(btn => {{
    btn.addEventListener('click', () => {{
      pills.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activePhase = btn.dataset.phase;
      applyFilters();
    }});
  }});
  sessionSelect.addEventListener('change', applyFilters);
  searchBox.addEventListener('input', applyFilters);

  threadsBtn.addEventListener('click', () => {{
    threadsOpen = !threadsOpen;
    threadsBtn.classList.toggle('active', threadsOpen);
    threadsBtn.textContent = threadsOpen ? 'Collapse threads' : 'Expand all threads';
    document.querySelectorAll('.thread-box').forEach(d => {{ d.open = threadsOpen; }});
  }});
  qaBtn.addEventListener('click', () => {{
    qaOpen = !qaOpen;
    qaBtn.classList.toggle('active', qaOpen);
    qaBtn.textContent = qaOpen ? 'Collapse decisions' : 'Expand all decisions';
    document.querySelectorAll('.qa-box').forEach(d => {{ d.open = qaOpen; }});
  }});
  compactBtn.addEventListener('click', () => {{
    const on = document.body.classList.toggle('compact');
    compactBtn.textContent = on ? 'Full view' : 'Compact view';
  }});

  document.querySelectorAll('.svg-bar-link').forEach(el => {{
    el.addEventListener('mouseenter', () => {{ chartTip.textContent = el.dataset.tip || ''; }});
    el.addEventListener('mouseleave', () => {{ chartTip.textContent = 'Hover a dot for details · click to jump to conversation'; }});
    el.addEventListener('click', () => {{
      if (activePhase !== 'all') {{
        activePhase = 'all';
        pills.forEach(b => b.classList.toggle('active', b.dataset.phase === 'all'));
        applyFilters();
      }}
    }});
  }});

  document.querySelectorAll('.copy-btn').forEach(btn => {{
    btn.addEventListener('click', async () => {{
      const text = RAW_PROMPTS[btn.dataset.copyIdx] || '';
      try {{ await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }}
      catch (_) {{
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove(); btn.textContent = 'Copied';
      }}
      setTimeout(() => {{ btn.textContent = 'Copy'; }}, 1400);
    }});
  }});
  applyFilters();

  // Plan tab filters (if present)
  const planPills = Array.from(document.querySelectorAll('#plan-pills .pill'));
  const planSections = Array.from(document.querySelectorAll('#tab-plan [data-plan-section]'));
  const planItems = Array.from(document.querySelectorAll('#tab-plan [data-plan-item]'));
  const planSearch = document.getElementById('plan-search');
  if (planPills.length && planSearch) {{
    let activePlanFilter = 'open';
    function applyPlanFilters() {{
      const q = (planSearch.value || '').trim().toLowerCase();
      for (const sec of planSections) {{
        const allowed = (sec.dataset.planSection || '').split(' ');
        sec.classList.toggle('hidden', !(q || allowed.includes(activePlanFilter)));
      }}
      for (const item of planItems) {{
        item.classList.toggle('hidden', !(!q || (item.dataset.search || '').includes(q)));
      }}
    }}
    planPills.forEach(btn => {{
      btn.addEventListener('click', () => {{
        planPills.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activePlanFilter = btn.dataset.planFilter;
        applyPlanFilters();
      }});
    }});
    planSearch.addEventListener('input', applyPlanFilters);
    applyPlanFilters();
  }}
}})();
</script>
</body>
</html>
"""


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description="Build HTML Prompt Timeline & raw Markdown archive from config.json.")
    ap.add_argument("config", help="Path to project config.json")
    args = ap.parse_args()

    cfg_path = Path(args.config).expanduser().resolve()
    workspace = cfg_path.parent
    dist_dir = workspace / "dist"
    manifest_path = workspace / "manifest.json"

    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    dist_dir.mkdir(parents=True, exist_ok=True)

    prompts, stats = load_sessions(cfg)
    if not prompts:
        print("[ERROR] No active user prompts found in configured sessions.", file=sys.stderr)
        return 1

    repo = Path(cfg["repoPath"]).expanduser().resolve()
    repo_url = cfg.get("repoUrl") or derive_repo_url(repo)
    git_stats = load_git_and_code_stats(cfg, prompts)
    ctx_summary = load_context_summaries(cfg)
    plan_data = load_plan_and_ideas(cfg)
    convs = build_conversations(cfg, prompts)

    hygiene_hits = run_hygiene_scan(prompts)
    if hygiene_hits:
        print(f"[WARN] Hygiene scan found {len(hygiene_hits)} potential sensitive hit(s):", file=sys.stderr)
        for h in hygiene_hits:
            print(f"  Prompt #{h['prompt']}: {h['rule']} -> {h['snippet']}", file=sys.stderr)
    else:
        print("[OK] Hygiene scan: 0 sensitive hits across all prompts & Q&A notes.")

    pub = cfg.get("publish", {})
    html_name = pub.get("htmlFilename", "index.html")
    md_name = pub.get("mdFilename", "prompts.md")

    md_path = dist_dir / md_name
    html_path = dist_dir / html_name
    md_path.write_text(build_markdown(cfg, convs, prompts, stats, git_stats, repo_url), encoding="utf-8")
    html_path.write_text(
        build_html(cfg, convs, prompts, stats, ctx_summary, git_stats, plan_data, repo_url),
        encoding="utf-8",
    )

    manifest: dict[str, Any] = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["project"] = cfg["project"]
    manifest["workspace"] = str(workspace)
    if pub:
        manifest["publish"] = pub
    manifest["lastBuild"] = {
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "repoHead": git_stats["head_sha"],
        "conversations": len(convs),
        "activePrompts": len(prompts),
        "rawUserMessages": stats["raw_user_messages"],
        "qaCalls": stats["qa_calls"],
        "qaDecisions": stats["qa_decisions"],
        "prCount": git_stats["pr_count"],
        "openPlanItems": sum(1 for x in plan_data["plan_items"] if x["status"] != "done") if plan_data else 0,
        "futureIdeas": len(plan_data["future_ideas"]) if plan_data else 0,
        "knownIssues": len(plan_data["known_issues"]) if plan_data else 0,
        "hygieneHits": len(hygiene_hits),
        "htmlPath": str(html_path),
        "htmlBytes": html_path.stat().st_size,
        "mdPath": str(md_path),
        "mdBytes": md_path.stat().st_size,
    }
    manifest.setdefault("publishes", [])
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    print(f"[OK] Built HTML: {html_path} ({html_path.stat().st_size:,} B)")
    print(f"[OK] Built MD:   {md_path} ({md_path.stat().st_size:,} B)")
    print(
        f"[OK] Stats: {len(convs)} conversations ({len(prompts)} prompts, {stats['qa_decisions']} Q&A decisions), "
        f"{git_stats['pr_count']} PRs"
        + (f", {manifest['lastBuild']['openPlanItems']} open plan / {manifest['lastBuild']['futureIdeas']} ideas / {manifest['lastBuild']['knownIssues']} issues" if plan_data else "")
    )
    return 1 if hygiene_hits else 0


if __name__ == "__main__":
    raise SystemExit(main())
