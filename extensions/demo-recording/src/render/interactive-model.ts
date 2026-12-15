/**
 * Deterministic data model for Item 34 (Interactive HTML walkthrough deliverable, Feedback #1).
 *
 * Extracts brand tokens/logos, hero metadata, timestamped chapters (`why` / `so_what`),
 * WebVTT caption/transcript cues, proof/KPI cards from findings, filterable gallery images
 * from take keyframes & discovery screens, and standalone slide timelines — with optional
 * curation via `<project>/interactive.json`. Zero LLM calls.
 */

import fs from "node:fs";
import path from "node:path";
import { readAnnotations } from "../annotations/file.ts";
import { loadBrandDir, resolveBrand } from "../brand/brand.ts";
import { readReport } from "../discovery/report.ts";
import { readStoryboard } from "../storyboard/store.ts";
import { briefFieldValue } from "../workdir/brief.ts";
import { type Finding, listFindings } from "../workdir/findings.ts";
import type { RenderRecord, RenderVariantRec } from "./store.ts";

export interface InteractiveCue {
  start: number;
  end: number;
  text: string;
  chapterId?: string;
}

export interface InteractiveCallout {
  text: string;
  start: number;
  end: number;
}

export interface InteractiveChapter {
  id: string;
  index: number;
  pill: string;
  title: string;
  start: number;
  end: number;
  summary: string;
  why?: string;
  soWhat?: string;
  contrast?: string;
  keyframeDataUrl?: string;
  callouts: InteractiveCallout[];
}

export interface InteractiveKpi {
  label: string;
  value: string;
  sub: string;
  tone: "accent" | "ok" | "warn";
}

export interface InteractiveGalleryItem {
  id: string;
  title: string;
  desc: string;
  category: string;
  categoryLabel: string;
  dataUrl: string;
  chapterStart?: number;
}

export interface InteractiveReferenceCard {
  eyebrow?: string;
  title: string;
  body?: string;
  code?: string;
}

export interface InteractiveSlide {
  start: number;
  end: number;
  chapterId: string;
  title: string;
  dataUrl: string;
}

export interface InteractiveBrand {
  name: string;
  displayName: string;
  accent: string;
  backdrop: string;
  backdropTo: string;
  pill: string;
  pillText: string;
  logoLightDataUrl?: string;
  logoDarkDataUrl?: string;
  fontFamily: string;
  fontDataUrl?: string;
  fontFormat?: string;
}

export interface InteractiveOverride {
  eyebrow?: string;
  title?: string;
  summary?: string;
  ctaUrl?: string;
  ctaLabel?: string;
  hideGallery?: boolean;
  hideTranscript?: boolean;
  kpis?: InteractiveKpi[];
  referenceCards?: InteractiveReferenceCard[];
}

export interface InteractiveModel {
  brand: InteractiveBrand;
  meta: {
    project: string;
    appName: string;
    appUrl?: string;
    ctaUrl?: string;
    ctaLabel?: string;
    eyebrow: string;
    title: string;
    summary: string;
    depth?: string;
    persona?: string;
    durationSec: number;
    videoFileName: string;
    renderVersion: number;
    hideGallery: boolean;
    hideTranscript: boolean;
  };
  posterDataUrl?: string;
  chapters: InteractiveChapter[];
  cues: InteractiveCue[];
  kpis: InteractiveKpi[];
  gallery: InteractiveGalleryItem[];
  slides: InteractiveSlide[];
  referenceCards: InteractiveReferenceCard[];
}

export const OVERRIDE_FILE = "interactive.json";
const MAX_GALLERY_ITEMS = 24;
const MAX_EMBED_BYTES = 2 * 1024 * 1024;

/** Allow only http(s) URLs in generated HTML links (blocks javascript:, data:, file:, etc.). */
export function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {
    // invalid URL
  }
  return undefined;
}

/** Parse a WebVTT timestamp (`HH:MM:SS.mmm` or `MM:SS.mmm`) into seconds. */
function parseVttTime(raw: string): number | undefined {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(raw.trim());
  if (!m) return undefined;
  const h = Number(m[1] ?? 0);
  const min = Number(m[2] ?? 0);
  const sec = Number(m[3] ?? 0);
  const ms = Number((m[4] ?? "0").padEnd(3, "0"));
  return +(h * 3600 + min * 60 + sec + ms / 1000).toFixed(3);
}

/** Parse WebVTT transcript into sorted `{ start, end, text }` cues. */
export function parseVttCues(vtt: string): InteractiveCue[] {
  const blocks = vtt.replace(/\r\n/g, "\n").split(/\n{2,}/);
  const cues: InteractiveCue[] = [];
  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    if (lines[0]?.startsWith("WEBVTT") || lines[0]?.startsWith("NOTE")) continue;
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) continue;
    const arrowLine = lines[arrowIdx] as string;
    const [rawStart, rawEndRest] = arrowLine.split("-->");
    const rawEnd = rawEndRest?.trim().split(/\s+/)[0] ?? "";
    const start = parseVttTime(rawStart ?? "");
    const end = parseVttTime(rawEnd);
    if (start === undefined || end === undefined || end < start) continue;
    const text = lines
      .slice(arrowIdx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}

function fileToDataUrl(file: string, fallbackMime?: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const st = fs.statSync(file);
  if (!st.isFile() || st.size === 0 || st.size > MAX_EMBED_BYTES) return undefined;
  const ext = path.extname(file).toLowerCase();
  const mime =
    ext === ".svg"
      ? "image/svg+xml"
      : ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".woff2"
              ? "font/woff2"
              : ext === ".ttf"
                ? "font/ttf"
                : ext === ".otf"
                  ? "font/otf"
                  : fallbackMime;
  if (!mime) return undefined;
  return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
}

/** Validate and read optional `<project>/interactive.json` curation overrides. */
export function readInteractiveOverride(projectDir: string): InteractiveOverride | undefined {
  const file = path.join(projectDir, OVERRIDE_FILE);
  if (!fs.existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${OVERRIDE_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${OVERRIDE_FILE} must contain a JSON object`);
  }
  const o = raw as Record<string, unknown>;
  const str = (key: string, max: number): string | undefined => {
    const v = o[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error(`${OVERRIDE_FILE}: "${key}" must be a string`);
    const t = v.trim();
    if (!t) return undefined;
    return t.slice(0, max);
  };
  const out: InteractiveOverride = {};
  const eyebrow = str("eyebrow", 160);
  if (eyebrow) out.eyebrow = eyebrow;
  const title = str("title", 160);
  if (title) out.title = title;
  const summary = str("summary", 500);
  if (summary) out.summary = summary;
  const ctaLabel = str("ctaLabel", 80);
  if (ctaLabel) out.ctaLabel = ctaLabel;
  if (o.ctaUrl !== undefined) {
    const u = safeHttpUrl(o.ctaUrl);
    if (!u) throw new Error(`${OVERRIDE_FILE}: "ctaUrl" must be an http(s) URL`);
    out.ctaUrl = u;
  }
  if (typeof o.hideGallery === "boolean") out.hideGallery = o.hideGallery;
  if (typeof o.hideTranscript === "boolean") out.hideTranscript = o.hideTranscript;

  if (o.kpis !== undefined) {
    if (!Array.isArray(o.kpis) || o.kpis.length > 8) {
      throw new Error(`${OVERRIDE_FILE}: "kpis" must be an array of at most 8 items`);
    }
    out.kpis = o.kpis.map((item, i) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`${OVERRIDE_FILE}: kpis[${i}] must be an object`);
      }
      const k = item as Record<string, unknown>;
      const label = typeof k.label === "string" ? k.label.trim().slice(0, 80) : "";
      const value = typeof k.value === "string" ? k.value.trim().slice(0, 60) : "";
      const sub = typeof k.sub === "string" ? k.sub.trim().slice(0, 200) : "";
      if (!label || !value) {
        throw new Error(`${OVERRIDE_FILE}: kpis[${i}] requires non-empty "label" and "value"`);
      }
      const tone = k.tone === "ok" || k.tone === "warn" || k.tone === "accent" ? k.tone : "accent";
      return { label, value, sub, tone };
    });
  }

  if (o.referenceCards !== undefined) {
    if (!Array.isArray(o.referenceCards) || o.referenceCards.length > 6) {
      throw new Error(`${OVERRIDE_FILE}: "referenceCards" must be an array of at most 6 items`);
    }
    out.referenceCards = o.referenceCards.map((item, i) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`${OVERRIDE_FILE}: referenceCards[${i}] must be an object`);
      }
      const r = item as Record<string, unknown>;
      const titleVal = typeof r.title === "string" ? r.title.trim().slice(0, 120) : "";
      if (!titleVal) throw new Error(`${OVERRIDE_FILE}: referenceCards[${i}] requires "title"`);
      const card: InteractiveReferenceCard = { title: titleVal };
      if (typeof r.eyebrow === "string" && r.eyebrow.trim())
        card.eyebrow = r.eyebrow.trim().slice(0, 80);
      if (typeof r.body === "string" && r.body.trim()) card.body = r.body.trim().slice(0, 600);
      if (typeof r.code === "string" && r.code.trim()) card.code = r.code.slice(0, 4000);
      return card;
    });
  }

  return out;
}

const METRIC_RE =
  /([\$€£]?\d+(?:[.,]\d+)?(?:\s*[–-]\s*\d+(?:[.,]\d+)?)?\s*(?:%|×|x|ms|s|min|k|M|B|GB|MB|\/[\w-]+)?)/;

const KIND_LABEL: Record<string, string> = {
  value: "Observed Metric",
  strength: "Key Strength",
  meaning: "Why It Matters",
  "use-case": "Core Use Case",
  friction: "Friction Noted",
  weakness: "Caveat",
};

/** Deterministically pick up to 4 high-signal KPI / proof cards from findings & report. */
export function extractKpisFromFindings(
  findings: Finding[],
  reportSummary?: { found?: { text: string }[] },
): InteractiveKpi[] {
  const usable = findings.filter(
    (f) =>
      f.state !== "ignore" &&
      f.source === "agent" &&
      ["value", "strength", "meaning", "use-case"].includes(f.kind),
  );
  // Rank USE findings first, then value > strength > meaning > use-case.
  const kindRank: Record<string, number> = { value: 0, strength: 1, meaning: 2, "use-case": 3 };
  usable.sort((a, b) => {
    const su = (a.state === "use" ? 0 : 1) - (b.state === "use" ? 0 : 1);
    if (su !== 0) return su;
    return (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9);
  });

  const cards: InteractiveKpi[] = [];
  for (const f of usable.slice(0, 4)) {
    const m = METRIC_RE.exec(f.text);
    const value =
      m?.[1]?.trim() ??
      f.text
        .split(/[.:;—–]/)[0]
        ?.trim()
        .slice(0, 36) ??
      f.kind;
    cards.push({
      label: KIND_LABEL[f.kind] ?? f.kind,
      value,
      sub: f.text.length > 140 ? `${f.text.slice(0, 137)}…` : f.text,
      tone: f.kind === "value" || f.kind === "strength" ? "ok" : "accent",
    });
  }

  if (cards.length === 0 && reportSummary?.found?.length) {
    for (const item of reportSummary.found.slice(0, 3)) {
      const m = METRIC_RE.exec(item.text);
      cards.push({
        label: "Discovery Highlight",
        value:
          m?.[1]?.trim() ??
          item.text
            .split(/[.:;—–]/)[0]
            ?.trim()
            .slice(0, 36) ??
          "Observed",
        sub: item.text.length > 140 ? `${item.text.slice(0, 137)}…` : item.text,
        tone: "accent",
      });
    }
  }
  return cards;
}

function loadInteractiveBrand(root: string, brandName: string): InteractiveBrand {
  const resolved = resolveBrand(root, brandName);
  const loaded = loadBrandDir(resolved.dir, resolved.builtin);
  const b = loaded.brand;
  const logoLightPath = b.logo.light ? path.join(loaded.dir, b.logo.light) : undefined;
  const logoDarkPath = b.logo.dark ? path.join(loaded.dir, b.logo.dark) : undefined;
  const fontPath = b.font.file ? path.join(loaded.dir, b.font.file) : undefined;
  const fontExt = fontPath ? path.extname(fontPath).toLowerCase() : "";
  const fontFormat =
    fontExt === ".woff2"
      ? "woff2"
      : fontExt === ".ttf"
        ? "truetype"
        : fontExt === ".otf"
          ? "opentype"
          : undefined;
  return {
    name: b.name,
    displayName: b.displayName || b.name,
    accent: b.colors.accent,
    backdrop: b.colors.backdrop,
    backdropTo: b.colors.backdropTo,
    pill: b.colors.pill,
    pillText: b.colors.pillText,
    ...(logoLightPath ? { logoLightDataUrl: fileToDataUrl(logoLightPath) } : {}),
    ...(logoDarkPath ? { logoDarkDataUrl: fileToDataUrl(logoDarkPath) } : {}),
    fontFamily: b.font.family || "system-ui, -apple-system, sans-serif",
    ...(fontPath && fontFormat ? { fontDataUrl: fileToDataUrl(fontPath), fontFormat } : {}),
  };
}

function listSceneKeyframes(takeDir: string, sceneId: string): { label: string; file: string }[] {
  const dir = path.join(takeDir, "keyframes", sceneId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
    .sort()
    .map((f) => ({
      label: f.replace(/^\d+-/, "").replace(/\.(jpe?g|png|webp)$/i, ""),
      file: path.join(dir, f),
    }));
}

export function buildInteractiveModel(opts: {
  root: string;
  projectDir: string;
  appDir: string;
  record: RenderRecord;
  variant: RenderVariantRec;
}): InteractiveModel {
  const { root, projectDir, appDir, record, variant } = opts;
  const variantDir = path.join(projectDir, variant.dir);
  const briefPath = path.join(projectDir, "brief.md");
  const briefText = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, "utf8") : "";
  const override = readInteractiveOverride(projectDir);

  const briefVal = (label: string) => {
    const v = briefFieldValue(briefText, label);
    return v && !/^_TODO_|^_none_$/i.test(v.trim()) ? v.trim() : undefined;
  };

  const projectSlug = path.basename(projectDir);
  const appName = briefVal("App") ?? projectSlug;
  const appUrl = safeHttpUrl(briefVal("URL"));
  const depth = briefVal("Depth");
  const persona = briefVal("Persona");
  const title = override?.title ?? briefVal("Title") ?? `${appName} — Interactive Walkthrough`;
  const summary =
    override?.summary ??
    briefVal("Subtitle") ??
    briefVal("Goal / key message") ??
    `Interactive product walkthrough of ${appName}.`;
  const eyebrow =
    override?.eyebrow ??
    [appName, depth ? `${depth.toUpperCase()} Walkthrough` : "Product Walkthrough"]
      .filter(Boolean)
      .join(" · ");

  const brand = loadInteractiveBrand(root, variant.brand);
  const posterDataUrl = variant.files.poster
    ? fileToDataUrl(path.join(variantDir, variant.files.poster))
    : undefined;

  // Read VTT cues from rendered variant.
  const vttPath = variant.files.vtt ? path.join(variantDir, variant.files.vtt) : undefined;
  const cues =
    vttPath && fs.existsSync(vttPath) ? parseVttCues(fs.readFileSync(vttPath, "utf8")) : [];

  // Read storyboard (find version recorded in take.json, else latest storyboard).
  const takeDir = path.join(projectDir, "takes", record.take);
  let sbVersion: number | undefined;
  try {
    const tm = JSON.parse(fs.readFileSync(path.join(takeDir, "take.json"), "utf8")) as {
      storyboardVersion?: number;
    };
    sbVersion = tm.storyboardVersion;
  } catch {
    // ignore
  }
  const sb = readStoryboard(projectDir, sbVersion)?.storyboard;

  // Read enabled callout annotations if available (anchored to scene start + offsetMs, or SRT when present).
  const sceneStartsMap = variant.timing?.sceneStart ?? {};
  const annFile =
    record.basedOn.annotations !== undefined
      ? readAnnotations(projectDir, record.basedOn.annotations)
      : undefined;
  const calloutsByScene = new Map<string, InteractiveCallout[]>();
  if (annFile) {
    for (const item of annFile.items) {
      if (!item.enabled || item.type !== "callout" || !item.text) continue;
      const baseMs = Number(sceneStartsMap[item.scene] ?? 0);
      const offMs = Number(item.anchor?.offsetMs ?? 0);
      const durMs = Math.max(500, Number(item.durMs ?? 2500));
      const startMs = Math.max(0, baseMs + offMs);
      const list = calloutsByScene.get(item.scene) ?? [];
      list.push({
        text: item.text,
        start: +(startMs / 1000).toFixed(2),
        end: +((startMs + durMs) / 1000).toFixed(2),
      });
      calloutsByScene.set(item.scene, list);
    }
  }

  // Build ordered chapters from variant.timing.sceneStart + storyboard metadata.
  const sceneStarts = variant.timing?.sceneStart ?? {};
  const sceneIds = Object.keys(sceneStarts).length
    ? Object.keys(sceneStarts).sort((a, b) => (sceneStarts[a] ?? 0) - (sceneStarts[b] ?? 0))
    : (sb?.scenes.map((s) => s.id) ?? []);
  const durationSec = Math.max(
    1,
    Number.isFinite(variant.durationSec) ? +variant.durationSec.toFixed(2) : 1,
  );

  const chapters: InteractiveChapter[] = [];
  const gallery: InteractiveGalleryItem[] = [];
  const slides: InteractiveSlide[] = [];

  const titleSec = variant.timing?.titleMs ? +(variant.timing.titleMs / 1000).toFixed(2) : 0;
  if (titleSec > 0 && posterDataUrl) {
    slides.push({
      start: 0,
      end: titleSec,
      chapterId: sceneIds[0] ?? "intro",
      title,
      dataUrl: posterDataUrl,
    });
  }

  for (let i = 0; i < sceneIds.length; i++) {
    const id = sceneIds[i] as string;
    const sc = sb?.scenes.find((s) => s.id === id);
    const startSec =
      sceneStarts[id] !== undefined
        ? +(Number(sceneStarts[id]) / 1000).toFixed(2)
        : +((i / Math.max(1, sceneIds.length)) * durationSec).toFixed(2);
    const nextId = sceneIds[i + 1];
    const endSec =
      nextId && sceneStarts[nextId] !== undefined
        ? +(Number(sceneStarts[nextId]) / 1000).toFixed(2)
        : durationSec;
    const scTitle = sc?.title ?? id;
    const summaryText =
      sc?.so_what ?? sc?.why ?? sc?.takeaway ?? sc?.narration_outline?.[0] ?? scTitle;

    // Collect keyframes for this scene (falling back to storyboard discovery thumbnail).
    const kfs = listSceneKeyframes(takeDir, id);
    const sceneImages: { label: string; dataUrl: string }[] = [];
    for (const kf of kfs) {
      const du = fileToDataUrl(kf.file);
      if (du) sceneImages.push({ label: kf.label, dataUrl: du });
    }
    if (sceneImages.length === 0 && sc?.screen) {
      const [sess, shot] = sc.screen.split("/");
      if (sess && shot) {
        const du = fileToDataUrl(path.join(appDir, "discovery", sess, "screens", `${shot}.jpg`));
        if (du) sceneImages.push({ label: "screen", dataUrl: du });
      }
    }

    const repDataUrl =
      sceneImages[Math.min(1, sceneImages.length - 1)]?.dataUrl ??
      sceneImages[0]?.dataUrl ??
      posterDataUrl;
    chapters.push({
      id,
      index: i + 1,
      pill: `${i + 1} · ${scTitle}`,
      title: scTitle,
      start: startSec,
      end: Math.max(startSec, endSec),
      summary: summaryText,
      ...(sc?.why ? { why: sc.why } : {}),
      ...(sc?.so_what ? { soWhat: sc.so_what } : {}),
      ...(sc?.contrast ? { contrast: sc.contrast } : {}),
      ...(repDataUrl ? { keyframeDataUrl: repDataUrl } : {}),
      callouts: calloutsByScene.get(id) ?? [],
    });

    // Populate standalone slides across this chapter's span.
    const slideSources = sceneImages.length
      ? sceneImages
      : repDataUrl
        ? [{ label: "poster", dataUrl: repDataUrl }]
        : [];
    if (slideSources.length) {
      const span = Math.max(0.5, endSec - startSec);
      const step = span / slideSources.length;
      slideSources.forEach((img, si) => {
        slides.push({
          start: +(startSec + si * step).toFixed(2),
          end: +(si === slideSources.length - 1 ? endSec : startSec + (si + 1) * step).toFixed(2),
          chapterId: id,
          title: `${scTitle}${img.label && img.label !== "start" && img.label !== "end" ? ` · ${img.label}` : ""}`,
          dataUrl: img.dataUrl,
        });
      });
    }

    // Add up to 3 representative frames per chapter into the filterable gallery (capped globally at MAX_GALLERY_ITEMS).
    const pickForGallery = sceneImages
      .filter((im) => im.label !== "start" || sceneImages.length === 1)
      .slice(0, 3);
    for (const [gi, im] of pickForGallery.entries()) {
      if (gallery.length >= MAX_GALLERY_ITEMS) break;
      gallery.push({
        id: `${id}-${gi}`,
        title: `${i + 1}. ${scTitle}${im.label && im.label !== "screen" ? ` — ${im.label}` : ""}`,
        desc: summaryText,
        category: id,
        categoryLabel: `${i + 1}. ${scTitle}`,
        dataUrl: im.dataUrl,
        chapterStart: startSec,
      });
    }
  }

  // Assign chapterId to each transcript cue for quick chapter context.
  for (const cue of cues) {
    let hit = chapters[0]?.id;
    for (const ch of chapters) {
      if (cue.start + 0.15 >= ch.start) hit = ch.id;
    }
    if (hit) cue.chapterId = hit;
  }

  const findings = listFindings(projectDir, { appDir });
  const report = readReport(projectDir);
  const kpis = override?.kpis ?? extractKpisFromFindings(findings, report);

  return {
    brand,
    meta: {
      project: projectSlug,
      appName,
      ...(appUrl ? { appUrl } : {}),
      ...(override?.ctaUrl ? { ctaUrl: override.ctaUrl } : {}),
      ...(override?.ctaLabel ? { ctaLabel: override.ctaLabel } : {}),
      eyebrow,
      title,
      summary,
      ...(depth ? { depth } : {}),
      ...(persona ? { persona } : {}),
      durationSec,
      videoFileName: variant.files.full,
      renderVersion: record.version,
      hideGallery: override?.hideGallery ?? false,
      hideTranscript: override?.hideTranscript ?? false,
    },
    ...(posterDataUrl ? { posterDataUrl } : {}),
    chapters,
    cues,
    kpis,
    gallery,
    slides,
    referenceCards: override?.referenceCards ?? [],
  };
}
