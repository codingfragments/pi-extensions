import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildSidecarSystemPrompt } from "./src/bridge.ts";
import { ACTIVE_SESSION_ENTRY, TutorRuntime } from "./src/runtime.ts";
import { overallPercent } from "./src/store.ts";
import { registerTutorTools } from "./src/tools.ts";

const STATUS_KEY = "socratic-tutor";

const USAGE = [
  "/tutor                     open the Socratic Tutor web sidecar",
  "/tutor <topic>             start a new tutoring session on <topic> and open the sidecar",
  "/tutor open                open/re-open the sidecar URL in your browser",
  "/tutor sessions            list or switch saved tutoring sessions",
  "/tutor stop                stop the sidecar web server",
  "/tutor help                show this help",
].join("\n");

export default function (pi: ExtensionAPI) {
  const rt = new TutorRuntime({
    sender: {
      sendUserMessage: (content, options) => pi.sendUserMessage(content, options),
      appendEntry: (customType, data) => pi.appendEntry(customType, data),
    },
  });

  let latestCtx: ExtensionContext | null = null;

  const refreshFooter = () => {
    const ctx = latestCtx;
    if (!ctx?.hasUI) return;
    if (!rt.isServerRunning()) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const session = rt.getActiveSession();
    if (!session) {
      ctx.ui.setStatus(STATUS_KEY, "Tutor sidecar ready");
      return;
    }
    const pct = overallPercent(session);
    const branch = session.branches[session.activeBranchId]?.name ?? "main";
    ctx.ui.setStatus(STATUS_KEY, `Tutor: ${session.topic} (${pct}% · ${branch})`);
  };

  rt.onStatusChange(refreshFooter);

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    let savedId: string | null = null;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === ACTIVE_SESSION_ENTRY) {
        const data = entry.data as { sessionId?: string | null } | undefined;
        savedId = data?.sessionId ?? null;
      }
    }
    if (savedId) {
      rt.restoreSessionPointer(savedId);
    }
    refreshFooter();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    latestCtx = ctx;
    const session = rt.getActiveSession();
    if (!session || !rt.isServerRunning()) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${buildSidecarSystemPrompt(session)}`,
    };
  });

  pi.on("agent_start", async (_event, ctx) => {
    latestCtx = ctx;
    if (rt.isServerRunning()) {
      rt.setAgentActivity({ state: "thinking", detail: "Evaluating your answer..." });
    }
  });

  pi.on("tool_execution_start", async (event) => {
    if (!rt.isServerRunning()) return;
    const label =
      event.toolName === "socratic_tutor_visual"
        ? "Crafting a visual example..."
        : event.toolName === "socratic_tutor_map"
          ? "Updating skill & dependency map..."
          : event.toolName === "socratic_tutor_turn"
            ? "Preparing next question..."
            : `Running ${event.toolName}...`;
    rt.setAgentActivity({ state: "tool", detail: label });
  });

  pi.on("tool_execution_end", async () => {
    if (rt.isServerRunning()) {
      rt.setAgentActivity({ state: "thinking", detail: "Thinking..." });
    }
  });

  pi.on("agent_end", async () => {
    if (rt.isServerRunning()) {
      rt.setAgentActivity({ state: "idle" });
    }
  });

  pi.on("session_shutdown", async () => {
    if (latestCtx?.hasUI) {
      latestCtx.ui.setStatus(STATUS_KEY, undefined);
    }
    latestCtx = null;
    await rt.shutdown();
  });

  registerTutorTools(pi, rt);

  pi.registerCommand("tutor", {
    description:
      "Open the standalone Socratic Tutor web sidecar (/tutor [topic|open|sessions|stop])",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const trimmed = args.trim();
      const [first, ...rest] = trimmed ? trimmed.split(/\s+/) : [];
      const sub = first?.toLowerCase();

      if (sub === "help" || sub === "--help" || sub === "-h") {
        ctx.ui.notify(USAGE, "info");
        return;
      }

      if (sub === "stop") {
        if (!rt.isServerRunning()) {
          ctx.ui.notify("Socratic Tutor sidecar is not running.", "info");
          return;
        }
        await rt.stopServer();
        ctx.ui.notify("Stopped Socratic Tutor sidecar.", "info");
        return;
      }

      if (sub === "sessions") {
        const saved = rt.listSessions();
        if (saved.length === 0) {
          ctx.ui.notify("No saved tutoring sessions yet. Run /tutor <topic> to start one.", "info");
          return;
        }
        if (ctx.hasUI) {
          const items = saved.map(
            (s) =>
              `${s.topic} (${s.overallPercent}% · ${s.phase} · ${s.branchCount} branch${s.branchCount === 1 ? "" : "es"}) [${s.id}]`,
          );
          const picked = await ctx.ui.select("Switch Socratic Tutor session", items);
          if (!picked) return;
          const idx = items.indexOf(picked);
          const target = saved[idx];
          if (target) {
            rt.selectSession(target.id);
            const url = await rt.ensureServer({ open: true });
            ctx.ui.notify(`Switched to "${target.topic}" — ${url}`, "info");
          }
          return;
        }
        ctx.ui.notify(
          saved.map((s) => `- ${s.id}: ${s.topic} (${s.overallPercent}%)`).join("\n"),
          "info",
        );
        return;
      }

      if (sub === "open" || !trimmed) {
        const url = await rt.ensureServer({ open: true });
        const active = rt.getActiveSession();
        ctx.ui.notify(
          active
            ? `Socratic Tutor sidecar (${active.topic}): ${url}`
            : `Socratic Tutor sidecar opened: ${url}`,
          "info",
        );
        return;
      }

      // Otherwise treat the full args as a topic (e.g. "/tutor Rust lifetimes" or "/tutor --mastery Raft consensus").
      let targetLevel: 4 | 5 = 4;
      let topic = trimmed;
      if (sub === "--mastery" || sub === "--full") {
        targetLevel = 5;
        topic = rest.join(" ").trim();
      }
      if (!topic) {
        ctx.ui.notify("Provide a topic, e.g. /tutor Raft consensus", "warning");
        return;
      }

      const url = await rt.ensureServer({ open: true });
      rt.startSessionFromUi(topic, targetLevel);
      ctx.ui.notify(
        `Started Socratic Tutor on "${topic}" (target ${targetLevel}/5) — ${url}`,
        "info",
      );
    },
  });
}
