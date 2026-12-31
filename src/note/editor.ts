import { Extension, type JSONContent } from "@tiptap/react";
import Highlight from "@tiptap/extension-highlight";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Color, FontFamily, FontSize, TextStyle } from "@tiptap/extension-text-style";
import { Markdown } from "@tiptap/markdown";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { t } from "../i18n";
import { uiZoom } from "../lib/theme";

/** PRD F4-5: Ctrl+Shift+X strikethrough (TipTap's default is Ctrl+Shift+S). */
const StrikeShortcut = Extension.create({
  name: "strikeShortcut",
  addKeyboardShortcuts() {
    return { "Mod-Shift-x": () => this.editor.commands.toggleStrike() };
  },
});

/** Only images stored by the app itself may be shown; anything else would be a remote fetch. */
const LOCAL_IMAGE_SRC = /^(?:http:\/\/mmblob\.localhost|mmblob:)\//;
const SAFE_LINK = /^(?:https?:|mailto:)/i;

/**
 * Remote images (pasted HTML, Markdown `![](https://...)`, input rule) are never loaded:
 * they would leak the user's IP/activity and are blocked by the CSP anyway. Each one is
 * turned into a paragraph holding a link to the original address instead.
 */
const BlockRemoteImages = Extension.create({
  name: "blockRemoteImages",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("blockRemoteImages"),
        appendTransaction: (trs, _old, state) => {
          // Only the changed ranges can hold a new image: typing no longer walks the whole
          // document on every keystroke (PRD-0.2 B-09). Replacing the document (load,
          // paste over everything) still covers it entirely.
          const ranges: [number, number][] = [];
          for (const tr of trs) {
            if (!tr.docChanged) continue;
            for (const range of ranges) {
              range[0] = tr.mapping.map(range[0], -1);
              range[1] = tr.mapping.map(range[1], 1);
            }
            tr.mapping.maps.forEach((map, index) => {
              const rest = tr.mapping.slice(index + 1);
              map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
                ranges.push([rest.map(newStart, -1), rest.map(newEnd, 1)]);
              });
            });
          }
          if (ranges.length === 0) return null;
          const size = state.doc.content.size;
          const seen = new Set<number>();
          const found: { pos: number; node: PMNode }[] = [];
          for (const [from, to] of ranges) {
            state.doc.nodesBetween(Math.max(0, Math.min(from, to)), Math.min(size, Math.max(from, to)), (node, pos) => {
              if (node.type.name !== "image") return true;
              const src = typeof node.attrs.src === "string" ? node.attrs.src : "";
              if (!LOCAL_IMAGE_SRC.test(src) && !seen.has(pos)) {
                seen.add(pos);
                found.push({ pos, node });
              }
              return false;
            });
          }
          if (found.length === 0) return null;
          found.sort((a, b) => a.pos - b.pos);
          const { schema } = state;
          const tr = state.tr;
          // Back to front so earlier positions stay valid.
          for (const { pos, node } of found.reverse()) {
            const src = typeof node.attrs.src === "string" ? node.attrs.src : "";
            const label = (node.attrs.alt as string | null) || src;
            const link = SAFE_LINK.test(src) ? schema.marks.link?.create({ href: src }) : undefined;
            const text = label ? schema.text(label, link ? [link] : []) : null;
            const replacement = node.isInline ? text : schema.nodes.paragraph.create(null, text);
            if (replacement) tr.replaceWith(pos, pos + node.nodeSize, replacement);
            else tr.delete(pos, pos + node.nodeSize);
          }
          return tr;
        },
      }),
    ];
  },
});

export const extensions = [
  StarterKit.configure({
    // Links must never navigate the note window itself.
    link: { openOnClick: false, autolink: true },
  }),
  TaskList,
  // Screen readers announce the task, in the UI language (PRD-0.2 D-12).
  TaskItem.configure({
    nested: true,
    a11y: { checkboxLabel: (node) => t("note.taskCheckbox", { text: node.textContent || t("note.taskEmpty") }) },
  }),
  Highlight,
  TextStyle,
  Color,
  FontSize,
  FontFamily,
  Image.configure({ inline: false, allowBase64: false }),
  StrikeShortcut,
  BlockRemoteImages,
  Markdown,
];

/** Ticks or unticks the task a checkbox belongs to while the text itself is not editable.
 *  TipTap has already put the box back by the time the event gets here, so what counts is the
 *  document. Returns false when the box belongs to no task. */
export function toggleTask(view: EditorView, box: HTMLElement): boolean {
  const item = box.closest("li");
  if (!item || !view.dom.contains(item)) return false;
  const inside = view.state.doc.resolve(view.posAtDOM(item, 0));
  for (let depth = inside.depth; depth > 0; depth--) {
    const node = inside.node(depth);
    if (node.type.name !== "taskItem") continue;
    view.dispatch(view.state.tr.setNodeMarkup(inside.before(depth), undefined, { ...node.attrs, checked: !node.attrs.checked }));
    return true;
  }
  return false;
}

/** Scrolls the text area to the end of the selection that moves; `whole` shows all of it instead,
 *  or its start when it does not fit. ProseMirror's own version adds zoomed screen distances (App
 *  text size) to scroll offsets and overshoots. */
export function scrollToSelection(view: EditorView, whole = false): boolean {
  const area = view.dom.parentElement!;
  const box = area.getBoundingClientRect();
  const { from, to, head, anchor } = view.state.selection;
  // Where a line wraps, a selection that grows downwards ends on the line above the break.
  const start = view.coordsAtPos(whole ? from : head, !whole && head > anchor ? -1 : 1);
  const end = whole && from !== to ? view.coordsAtPos(to, -1) : start;
  const bottom = end.bottom - start.top <= box.height ? end.bottom : start.bottom;
  const margin = 5;
  const above = start.top - box.top - margin;
  const below = bottom - box.bottom + margin;
  const move = above < 0 ? above : below > 0 ? Math.min(below, above) : 0;
  area.scrollTop += move / uiZoom();
  return true;
}

/** Plain-text clipboard content that is most likely Markdown (pasted as formatted content). */
export function looksLikeMarkdown(text: string): boolean {
  return [
    /^#{1,6}\s+\S/m, // headings
    /^\s*[-*+]\s+\[[ xX]\]\s/m, // task lists
    /^\s*([-*+]|\d+\.)\s+\S/m, // lists
    /^```/m, // code fences
    /^>\s+\S/m, // quotes
    /\*\*[^*\n]+\*\*/, // bold
    /\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/, // links
  ].some((re) => re.test(text));
}

const BLOB_SRC = /^http:\/\/mmblob\.localhost\/(?:orig|preview|thumb)\/([0-9a-f]{64})$/;

/** Blob hash of a stored image URL (`http://mmblob.localhost/orig/<hash>`), or null. */
export function blobHashOf(src: string | null | undefined): string | null {
  return (src && BLOB_SRC.exec(src)?.[1]) || null;
}

/** Hashes of stored images referenced by the document, so unused blobs can be collected (PRD F7-2). */
export function blobHashes(doc: JSONContent): string[] {
  const found = new Set<string>();
  const walk = (node: JSONContent) => {
    const m = node.type === "image" && typeof node.attrs?.src === "string" ? BLOB_SRC.exec(node.attrs.src) : null;
    if (m) found.add(m[1]);
    node.content?.forEach(walk);
  };
  walk(doc);
  return [...found];
}

/** Link targets that may be handed to the default browser / mail client. */
export function isOpenableUrl(href: string): boolean {
  return SAFE_LINK.test(href.trim());
}

export { markdownForExport } from "./exportMarkdown";

/** Note toolbar text colours; each reads at 4.5:1 or better on every light yellow paper. */
export const TEXT_COLORS = ["#000000", "#bb1f1c", "#a34600", "#146c2e", "#1859b8", "#8a2ccf", "#c2185b", "#5f6368", "#ffffff"];
/** The same hues, brighter, for dark paper. */
export const TEXT_COLORS_ON_DARK = ["#000000", "#d93025", "#e8710a", "#188038", "#1a73e8", "#9334e6", "#c2185b", "#5f6368", "#ffffff"];
/** Typefaces offered in the note toolbar (all ship with Windows 10/11). */
export const FONT_FAMILIES: { label: string; css: string }[] = [
  { label: "맑은 고딕", css: '"Malgun Gothic"' },
  { label: "굴림", css: "Gulim" },
  { label: "돋움", css: "Dotum" },
  { label: "바탕", css: "Batang" },
  { label: "궁서", css: "Gungsuh" },
  { label: "Segoe UI", css: '"Segoe UI"' },
  { label: "Arial", css: "Arial" },
  { label: "Verdana", css: "Verdana" },
  { label: "Georgia", css: "Georgia" },
  { label: "Times New Roman", css: '"Times New Roman"' },
  { label: "Comic Sans MS", css: '"Comic Sans MS"' },
  { label: "Ink Free", css: '"Ink Free"' },
  { label: "Segoe Print", css: '"Segoe Print"' },
  { label: "Consolas", css: "Consolas" },
  { label: "Cascadia Code", css: '"Cascadia Code"' },
  { label: "Yu Gothic", css: '"Yu Gothic"' },
  { label: "Microsoft YaHei", css: '"Microsoft YaHei"' },
  { label: "Microsoft JhengHei", css: '"Microsoft JhengHei"' },
];

/** Font sizes offered in the note toolbar; null = the note's default size. */
export const FONT_SIZES: (number | null)[] = [null, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 36];
