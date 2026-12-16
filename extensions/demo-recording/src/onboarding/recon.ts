/**
 * Time-bounded Onboarding Recon pass (Item 38):
 *   1. Inspect local project context (`brief.md` TODOs, attached files/URLs, existing findings).
 *   2. Verify app access / login via the S7 probe (unless `sourcesOnly: true`).
 *      If login is required or app is unreachable, returns cleanly with actionable choices
 *      (run `/demo login` and resume, or rerun recon with `sourcesOnly: true`).
 *   3. Run a fast, read-only navigation crawl strictly bounded by `maxMin` (default 5 min) —
 *      enforced by a single absolute wall-time deadline so recon NEVER runs past its cap.
 *   4. Persist `<project>/onboarding/recon.json` atomically for the opinionated onboarding grill.
 */

import fs from "node:fs";
import path from "node:path";
import { hasState, looksLoggedOut, probeSession, statePath } from "../auth/session.ts";
import { launchBounded } from "../browser/bounded.ts";
import { effectiveFacts } from "../workdir/brief.ts";
import { listFindings } from "../workdir/findings.ts";
import type { AppInfo } from "../workdir/layout.ts";
import { writeFileAtomic } from "../workdir/versioning.ts";

export interface ReconPage {
  path: string;
  title: string;
  headings: string[];
  navLinks: number;
}

export interface ReconReport {
  schema: 1;
  project: string;
  appName: string;
  baseUrl: string;
  mode: "full" | "sources-only";
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  maxMs: number;
  timedOut: boolean;
  access: {
    state: "ok" | "login-required" | "unreachable" | "skipped";
    url: string;
    reason: string;
    hasSavedLogin: boolean;
  };
  sources: {
    briefPresent: boolean;
    briefHasTodos: boolean;
    briefTitle?: string;
    briefDepth?: string;
    briefLength?: string;
    files: string[];
    urls: string[];
    findingsCount: number;
  };
  crawl: {
    ran: boolean;
    pagesVisited: number;
    pages: ReconPage[];
    cappedByDeadline: boolean;
  };
  recommendations: {
    suggestedFocusAreas: string[];
    warnings: string[];
    nextAction: "grill" | "login-or-sources-only";
  };
}

export const reconPath = (projectDir: string) => path.join(projectDir, "onboarding", "recon.json");

export function readRecon(projectDir: string): ReconReport | undefined {
  const file = reconPath(projectDir);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ReconReport;
    return parsed?.schema === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inspectLocalSources(projectDir: string): ReconReport["sources"] {
  const briefFile = path.join(projectDir, "brief.md");
  const briefPresent = fs.existsSync(briefFile);
  const briefText = briefPresent ? fs.readFileSync(briefFile, "utf8") : "";
  const briefHasTodos = /\bTODO\b/i.test(briefText);
  const facts = briefPresent ? effectiveFacts(briefText) : undefined;

  const sourcesDir = path.join(projectDir, "sources");
  const files: string[] = [];
  if (fs.existsSync(sourcesDir)) {
    for (const entry of fs.readdirSync(sourcesDir)) {
      if (entry.startsWith(".")) continue;
      files.push(`sources/${entry}`);
    }
  }

  const urls = [...new Set([...briefText.matchAll(/https?:\/\/[^\s)>\]"']+/g)].map((m) => m[0]))];
  const findingsCount = listFindings(projectDir).length;

  return {
    briefPresent,
    briefHasTodos,
    ...(facts?.depth ? { briefDepth: facts.depth } : {}),
    ...(facts?.budget?.targetSec ? { briefLength: `${Math.round(facts.budget.targetSec)}s` } : {}),
    files: files.sort(),
    urls: urls.slice(0, 20),
    findingsCount,
  };
}

export interface AccessProbeFnResult {
  state: "ok" | "login-required" | "unreachable";
  url: string;
  reason: string;
}

export interface CrawlFnResult {
  pages: ReconPage[];
  cappedByDeadline: boolean;
}

async function defaultAccessProbe(opts: {
  root: string;
  app: AppInfo;
  remainingMs: number;
  signal?: AbortSignal;
}): Promise<AccessProbeFnResult> {
  const { root, app, remainingMs, signal } = opts;
  if (remainingMs <= 1000) {
    return { state: "unreachable", url: app.baseUrl, reason: "recon time budget exhausted" };
  }
  if (hasState(root, app.slug)) {
    const probed = await probeSession({ root, app });
    if (probed.state === "valid") {
      return { state: "ok", url: probed.url ?? app.baseUrl, reason: probed.reason };
    }
    if (probed.state === "expired") {
      return { state: "login-required", url: probed.url ?? app.baseUrl, reason: probed.reason };
    }
    return { state: "unreachable", url: probed.url ?? app.baseUrl, reason: probed.reason };
  }

  // No saved login: test whether baseUrl is directly accessible without auth (bounded headless check).
  const timeoutMs = Math.min(remainingMs, 18_000);
  const launched = await launchBounded({ headless: true });
  try {
    const context = await launched.browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(app.baseUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(timeoutMs, 12_000),
    });
    await page.waitForLoadState("load", { timeout: 3000 }).catch(() => {});
    const hasPassword = await page
      .locator('input[type="password"]:visible')
      .count()
      .then((n) => n > 0)
      .catch(() => false);
    const check = looksLoggedOut({ url: page.url(), hasPassword });
    if (check.out) {
      return { state: "login-required", url: page.url(), reason: check.reason };
    }
    return { state: "ok", url: page.url(), reason: "accessible without login" };
  } catch (err) {
    return {
      state: "unreachable",
      url: app.baseUrl,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await launched.close().catch(() => {});
  }
}

async function defaultNavCrawl(opts: {
  root: string;
  app: AppInfo;
  deadline: number;
  maxPages: number;
  signal?: AbortSignal;
  onProgress?: (msg: string, visited: number, maxPages: number) => void;
}): Promise<CrawlFnResult> {
  const { root, app, deadline, maxPages, signal, onProgress } = opts;
  const remaining = deadline - Date.now();
  if (remaining < 2500) return { pages: [], cappedByDeadline: true };

  const origin = new URL(app.baseUrl).origin;
  const authFile = hasState(root, app.slug) ? statePath(root, app.slug) : undefined;
  const launched = await launchBounded({ headless: true });
  const pages: ReconPage[] = [];
  let cappedByDeadline = false;
  try {
    const context = await launched.browser.newContext({
      viewport: { width: 1280, height: 800 },
      ...(authFile ? { storageState: authFile } : {}),
    });
    const page = await context.newPage();

    const extractPage = async (): Promise<{ info: ReconPage; links: string[] }> => {
      const snap = (await page.evaluate(`(() => {
        const title = (document.title || "").trim().slice(0, 120);
        const headings = [...document.querySelectorAll("h1, h2")]
          .map((h) => (h.textContent || "").trim().replace(/\\s+/g, " "))
          .filter(Boolean)
          .slice(0, 6);
        const navEls = document.querySelectorAll("nav a[href], aside a[href], header a[href], [role='navigation'] a[href]");
        const rawLinks = [...navEls]
          .map((a) => a.getAttribute("href") || "")
          .filter((h) => h && !h.startsWith("#") && !h.startsWith("mailto:") && !h.startsWith("javascript:"));
        return { title, headings, rawLinks };
      })()`)) as { title: string; headings: string[]; rawLinks: string[] };

      const u = new URL(page.url());
      const resolvedLinks: string[] = [];
      for (const href of snap.rawLinks) {
        try {
          const target = new URL(href, u.toString());
          if (target.origin !== origin) continue;
          const p = `${target.pathname}${target.search}`;
          if (!resolvedLinks.includes(p)) resolvedLinks.push(p);
        } catch {
          // ignore malformed href
        }
      }
      return {
        info: {
          path: `${u.pathname}${u.search}` || "/",
          title: snap.title,
          headings: snap.headings,
          navLinks: resolvedLinks.length,
        },
        links: resolvedLinks,
      };
    };

    const queue: string[] = [new URL(app.baseUrl).pathname + new URL(app.baseUrl).search];
    const seen = new Set<string>();

    while (queue.length > 0 && pages.length < maxPages) {
      if (signal?.aborted) break;
      const left = deadline - Date.now();
      if (left < 1500) {
        cappedByDeadline = true;
        break;
      }
      const nextPath = queue.shift() as string;
      if (seen.has(nextPath)) continue;
      seen.add(nextPath);
      const targetUrl = new URL(nextPath, origin).toString();
      onProgress?.(`crawling ${nextPath}`, pages.length, maxPages);
      try {
        await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(left, 8000),
        });
        await page
          .waitForLoadState("load", {
            timeout: Math.min(Math.max(500, deadline - Date.now()), 2000),
          })
          .catch(() => {});
        const curUrl = new URL(page.url());
        if (curUrl.origin !== origin) continue; // strict same-origin confinement
        const { info, links } = await extractPage();
        pages.push(info);
        for (const l of links) {
          if (!seen.has(l) && queue.length < maxPages * 2) queue.push(l);
        }
      } catch {
        // individual broken nav link never aborts the recon pass
      }
    }
    if (queue.length > 0 && Date.now() >= deadline - 1500) cappedByDeadline = true;
  } finally {
    await launched.close().catch(() => {});
  }
  return { pages, cappedByDeadline };
}

/**
 * Run the strictly time-bounded Onboarding Recon pass (`maxMin` default 5 min, hard wall-time cutoff).
 */
export async function runOnboardingRecon(opts: {
  root: string;
  projectDir: string;
  projectSlug: string;
  app: AppInfo;
  maxMin?: number;
  maxPages?: number;
  sourcesOnly?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  probeFn?: (args: {
    root: string;
    app: AppInfo;
    remainingMs: number;
    signal?: AbortSignal;
  }) => Promise<AccessProbeFnResult>;
  crawlFn?: (args: {
    root: string;
    app: AppInfo;
    deadline: number;
    maxPages: number;
    signal?: AbortSignal;
    onProgress?: (msg: string, visited: number, maxPages: number) => void;
  }) => Promise<CrawlFnResult>;
  onProgress?: (msg: string, done: number, total: number) => void;
}): Promise<ReconReport> {
  const nowFn = opts.now ?? Date.now;
  const maxMin = Math.min(15, Math.max(0.05, opts.maxMin ?? 5));
  const maxMs = Math.round(maxMin * 60_000);
  const maxPages = Math.min(24, Math.max(1, opts.maxPages ?? 12));
  const startedMs = nowFn();
  const deadline = startedMs + maxMs;
  const savedLogin = hasState(opts.root, opts.app.slug);

  opts.onProgress?.("inspecting brief & local sources…", 0, maxPages + 2);
  const sources = inspectLocalSources(opts.projectDir);

  let access: ReconReport["access"];
  const crawl: ReconReport["crawl"] = {
    ran: false,
    pagesVisited: 0,
    pages: [],
    cappedByDeadline: false,
  };
  let timedOut = false;

  if (opts.sourcesOnly) {
    access = {
      state: "skipped",
      url: opts.app.baseUrl,
      reason: "sources-only recon requested",
      hasSavedLogin: savedLogin,
    };
  } else {
    opts.onProgress?.(`checking access to ${opts.app.baseUrl}…`, 1, maxPages + 2);
    const probe = opts.probeFn ?? defaultAccessProbe;
    const probed = await probe({
      root: opts.root,
      app: opts.app,
      remainingMs: Math.max(0, deadline - nowFn()),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    access = {
      state: probed.state,
      url: probed.url,
      reason: probed.reason,
      hasSavedLogin: savedLogin,
    };

    if (access.state === "ok") {
      const left = deadline - nowFn();
      if (left <= 1000) {
        timedOut = true;
        crawl.cappedByDeadline = true;
      } else {
        const crawlImpl = opts.crawlFn ?? defaultNavCrawl;
        const crawled = await crawlImpl({
          root: opts.root,
          app: opts.app,
          deadline,
          maxPages,
          ...(opts.signal ? { signal: opts.signal } : {}),
          onProgress: (msg, visited, total) => opts.onProgress?.(msg, visited + 2, total + 2),
        });
        crawl.ran = true;
        crawl.pages = crawled.pages;
        crawl.pagesVisited = crawled.pages.length;
        crawl.cappedByDeadline = crawled.cappedByDeadline;
        if (crawled.cappedByDeadline || nowFn() >= deadline) timedOut = true;
      }
    }
  }

  const suggestedFocusAreas = crawl.pages
    .map((pg) => pg.headings[0] || pg.title || pg.path)
    .filter((v, idx, arr) => v && arr.indexOf(v) === idx)
    .slice(0, 6);

  const warnings: string[] = [];
  if (access.state === "login-required") {
    warnings.push(
      `Login required (${access.reason}). Run /demo login and re-run recon, or proceed with sources-only recon.`,
    );
  } else if (access.state === "unreachable") {
    warnings.push(
      `App unreachable (${access.reason}). Check the URL or proceed with sources-only recon.`,
    );
  }
  if (sources.briefHasTodos) {
    warnings.push(
      "brief.md still contains TODO placeholders — the onboarding grill will fill them.",
    );
  }
  if (crawl.cappedByDeadline) {
    warnings.push(`Recon hit its ${maxMin} min time limit after ${crawl.pagesVisited} page(s).`);
  }

  const finishedMs = nowFn();
  const report: ReconReport = {
    schema: 1,
    project: opts.projectSlug,
    appName: opts.app.name,
    baseUrl: opts.app.baseUrl,
    mode: opts.sourcesOnly ? "sources-only" : "full",
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
    elapsedMs: Math.max(0, finishedMs - startedMs),
    maxMs,
    timedOut,
    access,
    sources,
    crawl,
    recommendations: {
      suggestedFocusAreas,
      warnings,
      nextAction:
        access.state === "login-required" || access.state === "unreachable"
          ? "login-or-sources-only"
          : "grill",
    },
  };
  writeFileAtomic(reconPath(opts.projectDir), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export function formatReconSummary(r: ReconReport): string {
  const sec = (r.elapsedMs / 1000).toFixed(1);
  const lines = [
    `Onboarding recon (${r.mode}, ${sec}s / ${Math.round(r.maxMs / 1000)}s cap${r.timedOut ? " · capped" : ""}):`,
    `- Access: ${r.access.state} (${r.access.url} — ${r.access.reason})`,
    `- Local sources: brief=${r.sources.briefPresent ? (r.sources.briefHasTodos ? "present (has TODOs)" : "ready") : "missing"}, ${r.sources.files.length} file(s), ${r.sources.urls.length} URL(s), ${r.sources.findingsCount} existing finding(s)`,
  ];
  if (r.crawl.ran) {
    lines.push(`- Crawled ${r.crawl.pagesVisited} page(s):`);
    for (const pg of r.crawl.pages.slice(0, 10)) {
      const h = pg.headings[0] ? ` — "${pg.headings[0]}"` : pg.title ? ` — "${pg.title}"` : "";
      lines.push(`  • ${pg.path}${h} (${pg.navLinks} nav links)`);
    }
  }
  if (r.recommendations.suggestedFocusAreas.length) {
    lines.push(`- Candidate focus areas: ${r.recommendations.suggestedFocusAreas.join(" · ")}`);
  }
  for (const w of r.recommendations.warnings) lines.push(`- ⚠ ${w}`);
  lines.push(
    r.recommendations.nextAction === "login-or-sources-only"
      ? "Next: run `/demo login` to authenticate and resume recon, OR re-run with `sourcesOnly: true`."
      : "Next: grill the user on focus areas, audience, stance, tone/voice, length, brand & whether to run in standard mode or Autopilot.",
  );
  return lines.join("\n");
}
