// Pure helpers for the Render tab (item 28, R4-5, D-R4-28): one-click default render plan from Config
// and concise run-switcher labels.

/**
 * Compute the one-click default render button straight from Config (`data.defaults`) and `data.finalBlocker`.
 * When a final is possible, the default renders a final with the configured brands/subtitles/logoBug/annotationTypes.
 * Otherwise it falls back to a quick draft and explains why a final is not ready yet.
 */
export function quickRenderPlan(data) {
  const defaults = data?.defaults ?? {};
  const known = (data?.brands ?? []).map((b) => b.name);
  const baseBrand = defaults.brand || known[0] || "neutral";
  const canFinal = !!data?.hasEdit && !data?.finalBlocker;

  if (canFinal) {
    const wanted = (defaults.brands ?? [baseBrand]).filter(
      (b) => !known.length || known.includes(b),
    );
    const brands = wanted.length ? wanted : [baseBrand];
    const subtitles = defaults.subtitles === true;
    const logoBug = defaults.logoBug !== false;
    const annotationTypes = defaults.annotationTypes ?? "all";
    const interactive = defaults.interactive ?? "none";
    const acc = (data.annotationVersions ?? []).find((v) => v.accepted && v.usable);
    const ann = defaults.annotations ?? acc?.version ?? null;
    const brandWord = brands.length > 1 ? `${brands.length} brands` : brands[0];
    return {
      kind: "final",
      label: `Render final · ${brandWord}${subtitles ? " · subtitles" : ""}`,
      summary: `Final${ann !== null ? ` · annotations v${ann}` : ""} · ${brands.join(", ")}${subtitles ? " · subtitles" : ""}${interactive !== "none" ? ` · interactive (${interactive})` : ""}`,
      disabled: !brands.length,
      blockedFinalWhy: null,
      body: {
        kind: "final",
        ...(ann !== null ? { annotations: ann } : {}),
        brands,
        options: {
          annotationTypes,
          subtitles,
          logoBug,
          ...(interactive !== "none" ? { interactive } : {}),
        },
      },
    };
  }

  const ann = defaults.annotations ?? data?.annotationVersions?.[0]?.version ?? null;
  const brands = baseBrand ? [baseBrand] : [];
  return {
    kind: "draft",
    label: `Render draft · ${baseBrand}`,
    summary: `Draft · ${ann !== null ? `annotations v${ann}` : "no annotations"} · ${baseBrand}`,
    disabled: !data?.hasEdit || !brands.length,
    blockedFinalWhy: !data?.hasEdit
      ? "no edit yet: run the sync edit first"
      : (data?.finalBlocker ?? null),
    body: {
      kind: "draft",
      annotations: ann,
      brands,
      options: { annotationTypes: "all", subtitles: false, logoBug: true },
    },
  };
}

/** Concise label for a render in the title switcher dropdown. */
export function runOptionLabel(r) {
  const base = `${r.kind === "final" ? "Final" : "Draft"} v${r.version}`;
  let tag = "";
  if (r.accepted) tag = "Approved deliverable";
  else if (r.deleted) tag = "Files deleted";
  else if (r.pruned) tag = "Files pruned";
  else if (r.status !== "done") tag = r.status;
  else if (r.kind === "final" && r.qa) {
    const q = r.qa;
    tag =
      q.status === "blocked"
        ? `${q.blocking - q.confirmed} hard stop(s)`
        : q.status === "pass"
          ? q.high
            ? `Passed · ${q.high} to look at`
            : "Passed"
          : q.status === "confirmed"
            ? "Passed (confirmed)"
            : "QA error";
  } else if (r.kind === "draft" && r.basedOn?.annotations === undefined) {
    tag = "no annotations";
  }
  return tag ? `${base} · ${tag}` : base;
}
