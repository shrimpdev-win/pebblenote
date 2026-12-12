// Kept apart from editor.ts so windows without an editor (the note settings panel) can use it.
const BLOB_MD_IMAGE = /!\[([^\]\n]*)\]\(http:\/\/mmblob\.localhost\/[^)\s]*(?:\s+"[^"\n]*")?\)/g;

/**
 * Markdown for the system clipboard: app-internal image URLs (`http://mmblob.localhost/...`)
 * mean nothing outside PebbleNote, so each image becomes a plain placeholder.
 */
export function markdownForExport(md: string): string {
  return md.replace(BLOB_MD_IMAGE, (_m, alt: string) => (alt.trim() ? `[🖼 ${alt.trim()}]` : "[🖼]"));
}
