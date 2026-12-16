/**
 * Time-bounded Onboarding Recon pass (Item 38):
 *   1. Inspect real project context (`brief.md` TODO/`_TODO_` placeholders, `context/` attachments
 *      & active source/asset inputs via `projectSources()`, existing findings).
 *   2. Verify app access / login via the S7 probe (unless `sourcesOnly: true`), checking HTTP
 *      status codes (401/403 -> login-required, >=400 -> unreachable) and pausing cleanly on
 *      auth failure to offer `/demo login` or `sourcesOnly: true`.
 *   3. Run a strictly read-only, same-origin nav crawl:
 *      - Pre-request context routing blocks all non-GET/HEAD requests AND all cross-origin
 *        document navigations (including 3xx redirects BEFORE requests leave the browser!).
 *      - Pre-navigation safety check filters candidate nav links through `classify` + app
 *        `policy.json`, skipping blocked and mutating links (e.g. Sign out, Delete, Billing).
 *      - Re-checks `looksLoggedOut` on every crawled page.
 *      - Enforces ONE hard absolute wall-time deadline via an `AbortController` that immediately
 *        cancels & closes browser work when `maxMin` elapses.
 *   4. Persist `<project>/onboarding/recon.json` atomically for the opinionated onboarding grill.
 */

import fs from "node:fs";
import path from "node:path";
import { hasState, looksLoggedOut, statePath } from "../auth/session.ts";
import { type BoundedBrowser, launchBounded } from "../browser/bounded.ts";
import { classify, loadPolicy } from "../browser/safety.ts";
import { projectSources } from "../discovery/report.ts";
import { effectiveFacts } from "../workdir/brief.ts";
import { listFindings } from "../workdir/findings.ts";
import { type AppInfo, appDir } from "../workdir/layout.ts";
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
  webSearchAllowed: boolean;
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
    briefDepth?: string;
    briefLength?: string;
    files: string[];
    urls: string[];
    inputSources: string[];
    findingsCount: number;
  };
  crawl: {
    ran: boolean;
    pagesVisited: number;
    pages: ReconPage[];
    skippedUnsafeLinks: number;
    cappedByDeadline: boolean;
  };
  recommendations: {
    suggestedFocusAreas: string[];
    warnings: string[];
    nextAction: "grill" | "login-or-sources-only";
  };
}

export const reconPath = (projectDir: string) => path.join(projectDir, "onboarding", "recon.json");

const isStrArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isFinNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isOptStr = (v: unknown): boolean => v === undefined || typeof v === "string";

const VALID_RECON_MODES = new Set(["full", "sources-only"]);
const VALID_ACCESS_STATES = new Set(["ok", "login-required", "unreachable", "skipped"]);
const VALID_NEXT_ACTIONS = new Set(["grill", "login-or-sources-only"]);

export function readRecon(projectDir: string): ReconReport | undefined {
  const file = reconPath(projectDir);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== 1) {
      return undefined;
    }
    const access = parsed.access as Record<string, unknown> | undefined;
    const sources = parsed.sources as Record<string, unknown> | undefined;
    const crawl = parsed.crawl as Record<string, unknown> | undefined;
    const recs = parsed.recommendations as Record<string, unknown> | undefined;
    if (
      typeof parsed.project !== "string" ||
      typeof parsed.appName !== "string" ||
      typeof parsed.baseUrl !== "string" ||
      typeof parsed.mode !== "string" ||
      !VALID_RECON_MODES.has(parsed.mode) ||
      typeof parsed.webSearchAllowed !== "boolean" ||
      typeof parsed.startedAt !== "string" ||
      typeof parsed.finishedAt !== "string" ||
      !isFinNum(parsed.elapsedMs) ||
      !isFinNum(parsed.maxMs) ||
      typeof parsed.timedOut !== "boolean" ||
      !access ||
      typeof access.state !== "string" ||
      !VALID_ACCESS_STATES.has(access.state) ||
      typeof access.url !== "string" ||
      typeof access.reason !== "string" ||
      typeof access.hasSavedLogin !== "boolean" ||
      !sources ||
      typeof sources.briefPresent !== "boolean" ||
      typeof sources.briefHasTodos !== "boolean" ||
      !isOptStr(sources.briefDepth) ||
      !isOptStr(sources.briefLength) ||
      !isStrArray(sources.files) ||
      !isStrArray(sources.urls) ||
      !isStrArray(sources.inputSources) ||
      !isFinNum(sources.findingsCount) ||
      !crawl ||
      typeof crawl.ran !== "boolean" ||
      !isFinNum(crawl.pagesVisited) ||
      !isFinNum(crawl.skippedUnsafeLinks) ||
      typeof crawl.cappedByDeadline !== "boolean" ||
      !Array.isArray(crawl.pages) ||
      !crawl.pages.every(
        (pg) =>
          pg &&
          typeof pg === "object" &&
          typeof (pg as Record<string, unknown>).path === "string" &&
          typeof (pg as Record<string, unknown>).title === "string" &&
          isStrArray((pg as Record<string, unknown>).headings) &&
          isFinNum((pg as Record<string, unknown>).navLinks),
      ) ||
      !recs ||
      !isStrArray(recs.suggestedFocusAreas) ||
      !isStrArray(recs.warnings) ||
      typeof recs.nextAction !== "string" ||
      !VALID_NEXT_ACTIONS.has(recs.nextAction)
    ) {
      return undefined;
    }
    return parsed as unknown as ReconReport;
  } catch {
    return undefined;
  }
}

/** Matches plain `TODO` and markdown-italicized `_TODO_` / `*TODO*` placeholders in the default brief stub. */
const BRIEF_TODO_RE = /(?:^|[\s_*`(\[])TODO(?:$|[\s_*`)\],.:;!?])/i;

function inspectLocalSources(projectDir: string): ReconReport["sources"] {
  const briefFile = path.join(projectDir, "brief.md");
  const briefPresent = fs.existsSync(briefFile);
  const briefText = briefPresent ? fs.readFileSync(briefFile, "utf8") : "";
  const briefHasTodos = BRIEF_TODO_RE.test(briefText);
  const facts = briefPresent ? effectiveFacts(briefText) : undefined;

  // Reuse the canonical project attachment & source-input reader (`context/` + active source/asset refs).
  const attached = projectSources(projectDir);
  const briefUrls = [...briefText.matchAll(/https?:\/\/[^\s)>\]"']+/g)].map((m) => m[0]);
  const refUrls = attached.refs.filter((r) => /^https?:\/\//i.test(r));
  const urls = [...new Set([...briefUrls, ...refUrls])].slice(0, 20);
  const findingsCount = listFindings(projectDir).length;

  return {
    briefPresent,
    briefHasTodos,
    ...(facts?.depth ? { briefDepth: facts.depth } : {}),
    ...(facts?.budget?.targetSec ? { briefLength: `${Math.round(facts.budget.targetSec)}s` } : {}),
    files: [...attached.files].sort(),
    urls,
    inputSources: attached.inputs,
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
  skippedUnsafeLinks?: number;
  loginExpiredMidCrawl?: string;
  cappedByDeadline: boolean;
}

function allowedOriginsOf(baseOrigin: string, policyOrigins: string[]): Set<string> {
  const set = new Set<string>([baseOrigin]);
  for (const o of policyOrigins) {
    try {
      set.add(new URL(o).origin);
    } catch {
      // ignore invalid policy origin
    }
  }
  return set;
}

/**
 * Shared read-only & redirect-confining route guard for BOTH access probing and nav crawling:
 * - Blocks all non-GET/HEAD requests.
 * - Follows document navigations manually with `maxRedirects: 0`, blocking any redirect hop whose
 *   origin is outside `allowedOrigins` OR whose path trips the destructive/blocked policy BEFORE
 *   leaving the browser!
 */
async function installReadOnlyReconRoute(
  context: import("playwright").BrowserContext,
  allowedOrigins: Set<string>,
  policy: ReturnType<typeof loadPolicy>,
  initialStartUrl?: string,
): Promise<{ getEffectiveUrl: () => string | undefined; resetEffectiveUrl: () => void }> {
  let effectiveUrl: string | undefined;
  const startNorm = initialStartUrl ? new URL(initialStartUrl).toString() : undefined;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const method = req.method().toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return route.abort("blockedbyclient");
    }
    if (req.isNavigationRequest() || req.resourceType() === "document") {
      let curUrl: URL;
      try {
        curUrl = new URL(req.url());
        if (!allowedOrigins.has(curUrl.origin)) {
          return route.abort("blockedbyclient");
        }
      } catch {
        return route.abort("blockedbyclient");
      }
      // Enforce read-only safety classification on initial non-start document requests too (reject BOTH blocked & mutating).
      if (curUrl.toString() !== startNorm) {
        const initVerdict = classify(
          { action: "click", name: `${curUrl.pathname}${curUrl.search}`, sameOrigin: true },
          policy,
        );
        if (initVerdict.level !== "safe") {
          return route.abort("blockedbyclient");
        }
      }
      try {
        let hopUrl = curUrl.toString();
        for (let hop = 0; hop < 6; hop++) {
          const resp = await route.fetch({ url: hopUrl, maxRedirects: 0 });
          const st = resp.status();
          const loc = resp.headers().location;
          if (st >= 300 && st < 400 && loc) {
            const next = new URL(loc, hopUrl);
            if (!allowedOrigins.has(next.origin)) {
              return route.abort("blockedbyclient");
            }
            const hopVerdict = classify(
              { action: "click", name: `${next.pathname}${next.search}`, sameOrigin: true },
              policy,
            );
            if (hopVerdict.level !== "safe") {
              return route.abort("blockedbyclient");
            }
            hopUrl = next.toString();
            continue;
          }
          let isMainFrame = false;
          try {
            isMainFrame = req.isNavigationRequest() && req.frame().parentFrame() === null;
          } catch {
            isMainFrame = false;
          }
          if (isMainFrame) effectiveUrl = hopUrl;
          return route.fulfill({ response: resp });
        }
        return route.abort("blockedbyclient");
      } catch {
        return route.abort("failed");
      }
    }
    return route.continue();
  });
  return {
    getEffectiveUrl: () => effectiveUrl,
    resetEffectiveUrl: () => {
      effectiveUrl = undefined;
    },
  };
}

async function defaultAccessProbe(opts: {
  root: string;
  app: AppInfo;
  remainingMs: number;
  signal?: AbortSignal;
}): Promise<AccessProbeFnResult> {
  const { root, app, remainingMs, signal } = opts;
  if (signal?.aborted || remainingMs <= 500) {
    return { state: "unreachable", url: app.baseUrl, reason: "recon time budget exhausted" };
  }
  const baseOrigin = new URL(app.baseUrl).origin;
  const policy = loadPolicy(appDir(root, app.slug));
  const allowedOrigins = allowedOriginsOf(baseOrigin, policy.allowOrigins);
  const authFile = hasState(root, app.slug) ? statePath(root, app.slug) : undefined;

  // Strictly read-only, redirect-confined probe (works identically with OR without saved auth!)
  const timeoutMs = Math.min(remainingMs, 18_000);
  let launched: BoundedBrowser | undefined;
  const onAbort = () => {
    void launched?.close().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    launched = await launchBounded({ headless: true });
    if (signal?.aborted) throw new Error("recon aborted");
    const context = await launched.browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
      ...(authFile ? { storageState: authFile } : {}),
    });
    const routeGuard = await installReadOnlyReconRoute(
      context,
      allowedOrigins,
      policy,
      app.baseUrl,
    );
    const page = await context.newPage();
    const resp = await page.goto(app.baseUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(timeoutMs, 12_000),
    });
    if (!signal?.aborted) {
      await page.waitForLoadState("load", { timeout: Math.min(3000, timeoutMs) }).catch(() => {});
    }
    const effectiveUrl = routeGuard.getEffectiveUrl() ?? page.url();
    const status = resp?.status() ?? 0;
    if (status === 401 || status === 403) {
      return {
        state: "login-required",
        url: effectiveUrl,
        reason: `HTTP ${status} (${resp?.statusText() || "authentication required"})`,
      };
    }
    if (status >= 400) {
      return {
        state: "unreachable",
        url: effectiveUrl,
        reason: `HTTP ${status} (${resp?.statusText() || "error"})`,
      };
    }
    const hasPassword = await page
      .locator('input[type="password"]:visible')
      .count()
      .then((n) => n > 0)
      .catch(() => false);
    const check = looksLoggedOut({ url: effectiveUrl, hasPassword });
    if (check.out) {
      return { state: "login-required", url: effectiveUrl, reason: check.reason };
    }
    return {
      state: "ok",
      url: effectiveUrl,
      reason: authFile ? "saved login valid" : "accessible without login",
    };
  } catch (err) {
    return {
      state: "unreachable",
      url: app.baseUrl,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await launched?.close().catch(() => {});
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
  if (signal?.aborted || remaining < 1500) {
    return { pages: [], skippedUnsafeLinks: 0, cappedByDeadline: true };
  }

  const baseOrigin = new URL(app.baseUrl).origin;
  const policy = loadPolicy(appDir(root, app.slug));
  const allowedOrigins = allowedOriginsOf(baseOrigin, policy.allowOrigins);
  const authFile = hasState(root, app.slug) ? statePath(root, app.slug) : undefined;
  let launched: BoundedBrowser | undefined;
  const onAbort = () => {
    void launched?.close().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const pages: ReconPage[] = [];
  let skippedUnsafeLinks = 0;
  let loginExpiredMidCrawl: string | undefined;
  let cappedByDeadline = false;

  try {
    launched = await launchBounded({ headless: true });
    if (signal?.aborted || Date.now() >= deadline) {
      return { pages: [], skippedUnsafeLinks: 0, cappedByDeadline: true };
    }
    const context = await launched.browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
      ...(authFile ? { storageState: authFile } : {}),
    });

    const routeGuard = await installReadOnlyReconRoute(
      context,
      allowedOrigins,
      policy,
      app.baseUrl,
    );

    const page = await context.newPage();

    const extractPage = async (
      effectiveHref: string,
    ): Promise<{
      info: ReconPage;
      links: { path: string; label: string }[];
    }> => {
      const snap = (await page.evaluate(`(() => {
        const title = (document.title || "").trim().slice(0, 120);
        const headings = [...document.querySelectorAll("h1, h2")]
          .map((h) => (h.textContent || "").trim().replace(/\\s+/g, " "))
          .filter(Boolean)
          .slice(0, 6);
        const navEls = document.querySelectorAll("nav a[href], aside a[href], header a[href], [role='navigation'] a[href]");
        const rawLinks = [...navEls]
          .map((a) => ({
            href: a.getAttribute("href") || "",
            label: (a.getAttribute("aria-label") || a.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 100),
          }))
          .filter((x) => x.href && !x.href.startsWith("#") && !x.href.startsWith("mailto:") && !x.href.startsWith("javascript:"));
        return { title, headings, rawLinks };
      })()`)) as { title: string; headings: string[]; rawLinks: { href: string; label: string }[] };

      const u = new URL(effectiveHref);
      const resolvedLinks: { path: string; label: string }[] = [];
      const seenHere = new Set<string>();
      for (const item of snap.rawLinks) {
        try {
          const target = new URL(item.href, u.toString());
          if (!allowedOrigins.has(target.origin)) continue;
          const p = `${target.pathname}${target.search}`;
          if (seenHere.has(p)) continue;
          seenHere.add(p);
          resolvedLinks.push({ path: p, label: item.label || target.pathname });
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

    const startPath = new URL(app.baseUrl).pathname + new URL(app.baseUrl).search;
    const queue: { path: string; label: string }[] = [{ path: startPath, label: "Home" }];
    const seen = new Set<string>();

    while (queue.length > 0 && pages.length < maxPages) {
      if (signal?.aborted) break;
      const left = deadline - Date.now();
      if (left < 1000) {
        cappedByDeadline = true;
        break;
      }
      const next = queue.shift() as { path: string; label: string };
      if (seen.has(next.path)) continue;
      seen.add(next.path);

      // Pre-navigation safety filter (without role="link" so BOTH denylist AND mutating verbs like Create/Delete/Sign out are skipped!).
      if (pages.length > 0) {
        const verdict = classify(
          { action: "click", name: `${next.label} ${next.path}`, sameOrigin: true },
          policy,
        );
        if (verdict.level !== "safe") {
          skippedUnsafeLinks += 1;
          continue;
        }
      }

      const targetUrl = new URL(next.path, baseOrigin).toString();
      onProgress?.(`crawling ${next.path}`, pages.length, maxPages);
      routeGuard.resetEffectiveUrl();
      try {
        const resp = await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(left, 8000),
        });
        const afterGotoLeft = deadline - Date.now();
        if (afterGotoLeft > 300 && !signal?.aborted) {
          await page
            .waitForLoadState("load", { timeout: Math.min(afterGotoLeft, 2000) })
            .catch(() => {});
        }
        if (signal?.aborted || Date.now() >= deadline) {
          cappedByDeadline = true;
          break;
        }
        const effectiveHref = routeGuard.getEffectiveUrl() ?? page.url();
        const curUrl = new URL(effectiveHref);
        if (!allowedOrigins.has(curUrl.origin)) continue;
        // Re-check auth status on every traversed page using the true post-redirect URL
        const status = resp?.status() ?? 0;
        const hasPassword = await page
          .locator('input[type="password"]:visible')
          .count()
          .then((n) => n > 0)
          .catch(() => false);
        const authCheck = looksLoggedOut({ url: effectiveHref, hasPassword });
        if (status === 401 || status === 403 || authCheck.out) {
          loginExpiredMidCrawl =
            status === 401 || status === 403 ? `HTTP ${status} at ${next.path}` : authCheck.reason;
          break;
        }
        if (status >= 400) continue; // do not count HTTP 4xx/5xx error pages as valid crawled routes
        const { info, links } = await extractPage(effectiveHref);
        pages.push(info);
        for (const l of links) {
          if (!seen.has(l.path) && queue.length < maxPages * 2) queue.push(l);
        }
      } catch {
        // aborted cross-origin redirect or broken link never crashes recon
      }
    }
    if (queue.length > 0 && Date.now() >= deadline - 1000) cappedByDeadline = true;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await launched?.close().catch(() => {});
  }
  return {
    pages,
    skippedUnsafeLinks,
    ...(loginExpiredMidCrawl ? { loginExpiredMidCrawl } : {}),
    cappedByDeadline,
  };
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
  webSearchAllowed?: boolean;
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
  const maxMin = Math.min(15, Math.max(0.005, opts.maxMin ?? 5));
  const maxMs = Math.round(maxMin * 60_000);
  const maxPages = Math.min(24, Math.max(1, opts.maxPages ?? 12));
  const webSearchAllowed = opts.webSearchAllowed !== false;
  const startedMs = nowFn();
  const deadline = startedMs + maxMs;
  const savedLogin = hasState(opts.root, opts.app.slug);

  // Single absolute deadline AbortController linked to caller signal.
  const deadlineAc = new AbortController();
  const onCallerAbort = () => deadlineAc.abort();
  if (opts.signal?.aborted) deadlineAc.abort();
  else opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineFired = false;
  const deadlinePromise = new Promise<"deadline">((resolve) => {
    hardTimer = setTimeout(() => {
      deadlineFired = true;
      deadlineAc.abort();
      resolve("deadline");
    }, maxMs);
  });
  const abortPromise = opts.signal
    ? new Promise<"aborted">((resolve) => {
        if (opts.signal?.aborted) return resolve("aborted");
        opts.signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
      })
    : undefined;

  const raceBounded = <T>(work: Promise<T>): Promise<T | "deadline" | "aborted"> => {
    work.catch(() => {});
    const racers: Promise<T | "deadline" | "aborted">[] = [work, deadlinePromise];
    if (abortPromise) racers.push(abortPromise);
    return Promise.race(racers);
  };

  opts.onProgress?.("inspecting brief & local sources…", 0, maxPages + 2);
  const sources = inspectLocalSources(opts.projectDir);

  let access: ReconReport["access"];
  const crawl: ReconReport["crawl"] = {
    ran: false,
    pagesVisited: 0,
    pages: [],
    skippedUnsafeLinks: 0,
    cappedByDeadline: false,
  };
  let timedOut = false;

  try {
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
      const probeOutcome = await raceBounded(
        probe({
          root: opts.root,
          app: opts.app,
          remainingMs: Math.max(0, deadline - nowFn()),
          signal: deadlineAc.signal,
        }),
      );
      if (probeOutcome === "deadline" || probeOutcome === "aborted") {
        timedOut = probeOutcome === "deadline" || deadlineFired;
        crawl.cappedByDeadline = timedOut;
        access = {
          state: "unreachable",
          url: opts.app.baseUrl,
          reason:
            probeOutcome === "aborted"
              ? "recon cancelled"
              : `recon time cap (${maxMin} min) reached during access check`,
          hasSavedLogin: savedLogin,
        };
      } else {
        access = {
          state: probeOutcome.state,
          url: probeOutcome.url,
          reason: probeOutcome.reason,
          hasSavedLogin: savedLogin,
        };

        if (access.state === "ok") {
          const left = deadline - nowFn();
          if (left <= 500 || deadlineAc.signal.aborted) {
            timedOut = true;
            crawl.cappedByDeadline = true;
          } else {
            const crawlImpl = opts.crawlFn ?? defaultNavCrawl;
            const crawlOutcome = await raceBounded(
              crawlImpl({
                root: opts.root,
                app: opts.app,
                deadline,
                maxPages,
                signal: deadlineAc.signal,
                onProgress: (msg, visited, total) => opts.onProgress?.(msg, visited + 2, total + 2),
              }),
            );
            crawl.ran = true;
            if (crawlOutcome === "deadline" || crawlOutcome === "aborted") {
              timedOut = crawlOutcome === "deadline" || deadlineFired;
              crawl.cappedByDeadline = true;
            } else {
              crawl.pages = crawlOutcome.pages;
              crawl.pagesVisited = crawlOutcome.pages.length;
              crawl.skippedUnsafeLinks = crawlOutcome.skippedUnsafeLinks ?? 0;
              crawl.cappedByDeadline = crawlOutcome.cappedByDeadline;
              if (crawlOutcome.loginExpiredMidCrawl) {
                access = {
                  state: "login-required",
                  url: opts.app.baseUrl,
                  reason: `login required during crawl (${crawlOutcome.loginExpiredMidCrawl})`,
                  hasSavedLogin: savedLogin,
                };
              }
              if (crawlOutcome.cappedByDeadline || nowFn() >= deadline) timedOut = true;
            }
          }
        }
      }
    }
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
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
  if (crawl.skippedUnsafeLinks > 0) {
    warnings.push(
      `Skipped ${crawl.skippedUnsafeLinks} mutating/blocked nav link(s) to keep recon strictly read-only.`,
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
    webSearchAllowed,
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
    `Onboarding recon (${r.mode}, ${sec}s / ${Math.round(r.maxMs / 1000)}s cap${r.timedOut ? " · capped" : ""} · webSearch=${r.webSearchAllowed ? "allowed" : "disabled"}):`,
    `- Access: ${r.access.state} (${r.access.url} — ${r.access.reason})`,
    `- Local sources: brief=${r.sources.briefPresent ? (r.sources.briefHasTodos ? "present (has TODOs)" : "ready") : "missing"}, ${r.sources.files.length} context file(s), ${r.sources.urls.length} URL(s), ${r.sources.inputSources.length} source note(s), ${r.sources.findingsCount} existing finding(s)`,
  ];
  if (r.crawl.ran) {
    lines.push(
      `- Crawled ${r.crawl.pagesVisited} page(s)${r.crawl.skippedUnsafeLinks ? ` (${r.crawl.skippedUnsafeLinks} unsafe link(s) skipped)` : ""}:`,
    );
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
      : `Next: ${r.webSearchAllowed ? "optionally run 1–2 bounded public web searches (zero secrets), then " : "(webSearch is disabled — do NOT call web_search) "}grill the user on focus areas, audience, stance, tone/voice, length, brand & whether to run in standard mode or Autopilot.`,
  );
  return lines.join("\n");
}
