/**
 * Resolve `{ project, appName }` for a new feedback item without ever mixing
 * the active project's `appName` onto a different explicit project slug.
 */

import { openProject } from "../workdir/layout.ts";

export interface ActiveProjectMeta {
  slug: string;
  appName: string;
}

export function resolveFeedbackProjectMeta(
  root: string,
  requestedProject: string | null | undefined,
  requestedAppName: string | null | undefined,
  active?: ActiveProjectMeta | null,
): { project: string | null; appName: string | null } {
  // Explicit null means caller intentionally recorded "no project".
  if (requestedProject === null) {
    return {
      project: null,
      appName:
        typeof requestedAppName === "string" && requestedAppName.trim()
          ? requestedAppName.trim()
          : null,
    };
  }

  const trimmedProj = typeof requestedProject === "string" ? requestedProject.trim() : "";
  const trimmedApp = typeof requestedAppName === "string" ? requestedAppName.trim() : "";

  if (!trimmedProj) {
    // Omitted: fall back to the active project.
    return {
      project: active?.slug ?? null,
      appName: trimmedApp || active?.appName || null,
    };
  }

  if (trimmedApp) {
    return { project: trimmedProj, appName: trimmedApp };
  }

  if (active && active.slug === trimmedProj) {
    return { project: trimmedProj, appName: active.appName };
  }

  // Different explicit project: look up its own app metadata, or null if unknown.
  try {
    const found = openProject(root, trimmedProj);
    return { project: trimmedProj, appName: found.app.name };
  } catch {
    return { project: trimmedProj, appName: null };
  }
}
