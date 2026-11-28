export function sizeWords(bytes: number): string;
export function sinceWords(iso: string, now?: number): string;
export function deleteText(row: { slug: string; bytes: number; active: boolean }): string;
export function canTryWithoutDrafts(message: string): boolean;
export function switchProjectDialog(
  slug: string,
  current?: string | null,
  directorWorking?: boolean,
): { title: string; text: string; confirmLabel: string; danger: boolean };
