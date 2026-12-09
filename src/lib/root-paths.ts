// How the files of an uploaded folder or archive find each other once hosted.
//
// A site is served under /api/preview/<slug>/, never at the origin root, so two kinds of reference
// written for an ordinary web server need help:
//
// 1. Relative references in a nested page (`./style.css` in sub/page.html). Every HTML page gets a
//    <base> at its own folder (pageBaseHref), which makes them resolve as on any server. Sites
//    written for the earlier rule, "every reference relative to the site root", then ask for
//    sub/sub/page.css; legacyFallbacks lets the server answer with sub/page.css.
// 2. Root-absolute references (`/assets/app.js`, the default of Vite and CRA builds), which would
//    otherwise hit the platform's own routes. With the `rewriteRootPaths` setting on, the HTML and
//    CSS served for the page point them at the artifact's own file, but only when that file was
//    uploaded: `/explore`, `/` and anything else the upload does not contain are left alone.
//    The rewrite splices only the reference itself at its source offset, so the rest of the page
//    is served exactly as uploaded, and the stored upload is never modified.
import { parse, type DefaultTreeAdapterTypes } from "parse5";

/** The <base> for an HTML file: its own folder under the site's preview root. */
export function pageBaseHref(root: string, file: string): string {
  const dir = file.split("/").slice(0, -1);
  return root + dir.map(encodeURIComponent).join("/") + (dir.length ? "/" : "");
}

/** For a missing nested path, the same path with leading folders dropped, nearest first. */
export function legacyFallbacks(relative: string): string[] {
  const parts = relative.split("/");
  return parts.slice(1).map((_, i) => parts.slice(i + 1).join("/"));
}

/** Does `path` (decoded, no leading slash) name an uploaded file, or a folder with an index.html? */
export type FileExists = (path: string) => boolean;

/** One reference. Returns it unchanged unless it is root-absolute and names an uploaded file. */
function rewriteReference(value: string, depth: number, exists: FileExists): string {
  const lead = value.match(/^\s*/)![0];
  const ref = value.slice(lead.length);
  if (!ref.startsWith("/") || ref.startsWith("//")) return value;
  const cut = ref.search(/[?#]/);
  const rawPath = (cut < 0 ? ref : ref.slice(0, cut)).slice(1);
  if (!rawPath) return value; // "/" is the platform, not the artifact
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return value; }
  const folder = decoded.replace(/\/$/, "");
  if (!exists(decoded) && !exists(`${folder}/index.html`)) return value;
  return lead + "../".repeat(depth) + rawPath + (cut < 0 ? "" : ref.slice(cut));
}

const depthOf = (file: string) => file.split("/").length - 1;

function rewriteCss(css: string, depth: number, exists: FileExists): string {
  return css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (match, double?: string, single?: string, bare?: string) => {
      const value = double ?? single ?? bare ?? "";
      const next = rewriteReference(value, depth, exists);
      return next === value ? match : match.replace(value, next);
    })
    .replace(/(@import\s+)(["'])([^"']+)\2/gi, (match, prefix: string, quote: string, value: string) =>
      `${prefix}${quote}${rewriteReference(value, depth, exists)}${quote}`);
}

/** srcset candidates are split on commas; untouched pieces are rejoined exactly as written. */
function rewriteSrcset(value: string, depth: number, exists: FileExists): string {
  return value.split(",").map((piece) => piece.replace(/^(\s*)(\S+)/, (_m, space: string, url: string) => space + rewriteReference(url, depth, exists))).join(",");
}

/** Root-absolute references in a stylesheet, relative to the stylesheet's own folder. */
export function rewriteRootPathsInCss(css: string, file: string, exists: FileExists): string {
  return rewriteCss(css, depthOf(file), exists);
}

const URL_ATTRIBUTES = new Set(["src", "href", "xlink:href", "poster", "action", "formaction", "data"]);

/** Root-absolute references in an HTML page's attributes, inline styles and <style> blocks. */
export function rewriteRootPathsInHtml(html: string, file: string, exists: FileExists): string {
  const depth = depthOf(file);
  const edits: { start: number; end: number; text: string }[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(html, { sourceCodeLocationInfo: true })];
  while (pending.length) {
    const node = pending.pop()!;
    if ("childNodes" in node) pending.push(...node.childNodes);
    if ("content" in node && node.content) pending.push(node.content); // <template>
    if (!("tagName" in node)) continue;
    const located = node.sourceCodeLocation?.attrs ?? {};
    for (const [name, at] of Object.entries(located)) {
      const kind = URL_ATTRIBUTES.has(name) ? "url" : name === "srcset" || name === "imagesrcset" ? "srcset" : name === "style" ? "css" : null;
      if (!kind || !at) continue;
      // The attribute as written: name, optional `=`, then a quoted or bare value.
      const source = html.slice(at.startOffset, at.endOffset);
      const value = source.match(/^[^=]*=\s*(?:"([^"]*)"|'([^']*)'|(.*))$/s);
      if (!value) continue;
      const raw = value[1] ?? value[2] ?? value[3] ?? "";
      const next = kind === "url" ? rewriteReference(raw, depth, exists) : kind === "srcset" ? rewriteSrcset(raw, depth, exists) : rewriteCss(raw, depth, exists);
      if (next === raw) continue;
      const offset = at.startOffset + source.length - raw.length - (value[3] === undefined ? 1 : 0);
      edits.push({ start: offset, end: offset + raw.length, text: next });
    }
    if (node.tagName === "style") {
      for (const child of node.childNodes) {
        const at = child.sourceCodeLocation;
        if (child.nodeName !== "#text" || !at) continue;
        const raw = html.slice(at.startOffset, at.endOffset);
        const next = rewriteCss(raw, depth, exists);
        if (next !== raw) edits.push({ start: at.startOffset, end: at.endOffset, text: next });
      }
    }
  }
  edits.sort((a, b) => b.start - a.start);
  let out = html;
  for (const edit of edits) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}
