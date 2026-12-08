// References between the files of an uploaded folder or archive.
//
// 1. Every HTML page gets a <base> at its OWN folder, so `./style.css` and `../shared.css` in
//    `sub/page.html` mean what they mean on any other web server (it used to be the site root for
//    every page). Sites written for the old rule ("every reference relative to the site root") keep
//    working: a nested request that misses falls back to the same path with leading folders dropped.
// 2. With `rewriteRootPaths` on (ARTIFACT_REWRITE_ROOT_PATHS), root-absolute references such as
//    `/assets/app.js` (Vite's and CRA's default builds) are pointed at the artifact's own file when
//    that file was uploaded. Done at serve time, in HTML attributes, inline styles, <style> and CSS
//    files; nothing else in the page changes and the stored upload is never modified.
import { afterEach, describe, expect, it } from "vitest";
import { servePreviewFile } from "@/lib/preview";
import { createSite } from "@/lib/sites";
import { describeSettings } from "@/lib/settings";
import { folderFiles } from "./helpers";

afterEach(() => { delete process.env.ARTIFACT_REWRITE_ROOT_PATHS; });

async function site(files: Record<string, string>) {
  const { site } = await createSite({ mode: "folder", files: folderFiles(files) });
  return site.slug;
}
const text = async (slug: string, path?: string[]) => {
  const res = await servePreviewFile(slug, path);
  return { status: res.status, body: Buffer.from(res.body).toString("utf8") };
};
const page = (body: string, head = "") => `<!doctype html><html><head><title>t</title>${head}</head><body>${body}</body></html>`;

describe("each page's <base> is its own folder", () => {
  it("points a nested page at its folder, and the root page at the root", async () => {
    const slug = await site({ "index.html": page("home"), "sub/page.html": page("<link rel=stylesheet href=./page.css>"), "sub/page.css": "a{}" });
    expect((await text(slug)).body).toContain(`<base href="/api/preview/${slug}/">`);
    expect((await text(slug, ["sub", "page.html"])).body).toContain(`<base href="/api/preview/${slug}/sub/">`);
    // `./page.css` from sub/page.html now asks for sub/page.css, which exists.
    expect((await text(slug, ["sub", "page.css"])).status).toBe(200);
  });

  it("gives a nested entry page (no root index.html) its own folder too", async () => {
    const slug = await site({ "docs/index.html": page("<img src=logo.png>"), "docs/logo.png": "png", "notes.txt": "x" });
    expect((await text(slug)).body).toContain(`<base href="/api/preview/${slug}/docs/">`);
  });

  it("keeps sites written for the old root-relative rule working", async () => {
    // sub/page.html written as `href="sub/page.css"` (relative to the site root, as the old
    // contract said) now resolves to sub/sub/page.css; the server falls back to sub/page.css.
    const slug = await site({ "index.html": page("home"), "sub/page.html": page("<link rel=stylesheet href=sub/page.css>"), "sub/page.css": "a{color:red}" });
    const res = await text(slug, ["sub", "sub", "page.css"]);
    expect(res).toEqual({ status: 200, body: "a{color:red}" });
    // A genuinely missing file is still a 404.
    expect((await text(slug, ["sub", "missing.css"])).status).toBe(404);
  });
});

describe("rewriteRootPaths", () => {
  const files = {
    "index.html": page(
      `<script type="module" src="/assets/app.js"></script>
<a href="/explore">platform page</a> <a href="/">home</a> <a href="/docs/">docs</a>
<img srcset="/img/a.png 1x, /img/b.png 2x" src='/img/a.png'>
<DIV   style="background:url(/img/a.png)" data-keep=yes>kept as written</DIV>
<a href="/assets/app.js?v=1#top">with query</a> <a href="//cdn.example/x.js">cdn</a> <a href="/missing.js">missing</a>`,
      `<link rel="stylesheet" href="/assets/app.css"><style>@import "/assets/extra.css"; body{background:url('/img/b.png')}</style>`,
    ),
    "assets/app.js": "export {}",
    "assets/app.css": "@font-face{src:url(/fonts/f.woff2)} body{background:url(\"/img/a.png\")} .x{background:url(/nope.png)}",
    "assets/extra.css": "a{}",
    "img/a.png": "a", "img/b.png": "b", "fonts/f.woff2": "f",
    "docs/index.html": page("docs"),
    "sub/page.html": page(`<script src="/assets/app.js"></script>`),
  };

  it("is off by default, leaving root-absolute references alone", async () => {
    expect((await describeSettings()).find((s) => s.key === "rewriteRootPaths")).toMatchObject({ value: "off" });
    const slug = await site(files);
    expect((await text(slug)).body).toContain(`src="/assets/app.js"`);
  });

  it("points root-absolute references at the uploaded files, and only those", async () => {
    process.env.ARTIFACT_REWRITE_ROOT_PATHS = "on";
    const slug = await site(files);
    const html = (await text(slug)).body;
    expect(html).toContain(`<script type="module" src="assets/app.js"></script>`);
    expect(html).toContain(`<link rel="stylesheet" href="assets/app.css">`);
    expect(html).toContain(`srcset="img/a.png 1x, img/b.png 2x" src='img/a.png'`);
    expect(html).toContain(`<DIV   style="background:url(img/a.png)" data-keep=yes>kept as written</DIV>`);
    expect(html).toContain(`@import "assets/extra.css"; body{background:url('img/b.png')}`);
    expect(html).toContain(`href="assets/app.js?v=1#top"`);
    expect(html).toContain(`href="docs/"`); // a folder with an index.html
    // Not uploaded files: platform pages, the platform root, other origins, missing files.
    for (const kept of [`href="/explore"`, `href="/"`, `href="//cdn.example/x.js"`, `href="/missing.js"`]) expect(html).toContain(kept);
  });

  it("climbs out of a nested page's folder", async () => {
    process.env.ARTIFACT_REWRITE_ROOT_PATHS = "on";
    const slug = await site(files);
    expect((await text(slug, ["sub", "page.html"])).body).toContain(`<script src="../assets/app.js"></script>`);
  });

  it("rewrites url() in stylesheets relative to the stylesheet", async () => {
    process.env.ARTIFACT_REWRITE_ROOT_PATHS = "on";
    const slug = await site(files);
    expect((await text(slug, ["assets", "app.css"])).body).toBe("@font-face{src:url(../fonts/f.woff2)} body{background:url(\"../img/a.png\")} .x{background:url(/nope.png)}");
  });
});
