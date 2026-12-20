#!/usr/bin/env node
// Static site builder for occamlang.org — no dependencies.
//
// Each file in src/pages/**.html starts with a metadata comment:
//   <!--meta {"title": "...", "description": "...", "section": "learn"} -->
// and is wrapped in src/layout.html. Assets are copied verbatim.
// Output goes to dist/ using relative links so it also works from file://.

import { readFile, writeFile, mkdir, readdir, cp, rm, stat } from "node:fs/promises";
import { join, relative, dirname, posix } from "node:path";
import { loadPapers, paperPage, paperListHtml } from "./tools/archive.mjs";

const SRC = "src";
const OUT = "dist";

const NAV = [
  { href: "history.html", label: "History", section: "history" },
  { href: "csp.html", label: "CSP", section: "csp" },
  { href: "implementations.html", label: "Implementations", section: "implementations" },
  { href: "learn/index.html", label: "Learn", section: "learn" },
  { href: "archive.html", label: "Archive", section: "archive" },
  { href: "hardware.html", label: "Hardware", section: "hardware" },
];

async function walk(dir) {
  const out = [];
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    if ((await stat(p)).isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

function parseMeta(src, file) {
  const m = src.match(/^<!--meta\s+([\s\S]*?)-->\s*/);
  if (!m) throw new Error(`${file}: missing <!--meta {...} --> header`);
  return { meta: JSON.parse(m[1]), body: src.slice(m[0].length) };
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function render(layout, { rel, meta, body, head = "" }) {
  const depth = rel.split("/").length - 1;
  const root = depth ? "../".repeat(depth) : "./";
  const nav = NAV.map(
    (n) =>
      `<a href="${root}${n.href}"${n.section === meta.section ? ' aria-current="page"' : ""}>${n.label}</a>`
  ).join("\n        ");
  const title =
    meta.fullTitle || (meta.title === "occam" ? "occam — the language of communicating processes" : `${meta.title} — occam`);
  // function replacers so "$" in content is never treated as a replacement pattern
  return layout
    .replaceAll("{{title}}", () => esc(title))
    .replaceAll("{{description}}", () => esc(meta.description || ""))
    .replaceAll("{{section}}", () => esc(meta.section || ""))
    .replaceAll("{{canonical}}", () => `https://occamlang.org/${rel === "index.html" ? "" : rel}`)
    .replace("{{head}}", () => head)
    .replace("{{nav}}", () => nav)
    .replace("{{content}}", () => body.replaceAll("{{root}}", root))
    .replaceAll("{{root}}", root);
}

async function emit(rel, html) {
  const dest = join(OUT, rel);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, html);
}

// The sandbox (playground.html): its own scripts are in sandbox/; the Razor
// toolchain (sandbox/toolchain, built by sandbox/build-toolchain.sh), the
// editor and the C compiler (sandbox/node_modules, after "npm install" there)
// are copied when they are present.  Without them the page says that the
// compiler is not available.
async function copySandbox() {
  const parts = [
    ["sandbox/app", "sandbox/app"],
    ["sandbox/driver", "sandbox/driver"],
    ["sandbox/examples", "sandbox/examples"],
    ["sandbox/toolchain", "sandbox/toolchain"],
    ["sandbox/node_modules/monaco-editor/min/vs", "sandbox/vendor/monaco/vs"],
    ["sandbox/node_modules/@yowasp/clang/gen", "sandbox/vendor/clang"],
  ];
  const missing = [];
  for (const [from, to] of parts) {
    if (await stat(from).then(() => true, () => false)) await cp(from, join(OUT, to), { recursive: true });
    else missing.push(from);
  }
  if (missing.length) console.warn(`sandbox: not present, so not in the site: ${missing.join(", ")}`);
}

async function build() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await cp(join(SRC, "assets"), join(OUT, "assets"), { recursive: true });
  await cp(join(SRC, "papers"), join(OUT, "papers"), { recursive: true }).catch(() => {});
  for (const f of ["CNAME", "robots.txt", "favicon.svg"]) {
    await cp(join(SRC, f), join(OUT, f)).catch(() => {});
  }
  await copySandbox();

  const layout = await readFile(join(SRC, "layout.html"), "utf8");
  const pages = (await walk(join(SRC, "pages"))).filter((p) => p.endsWith(".html"));
  const urls = [];

  const archive = await loadPapers(join(SRC, "assets", "data"));
  // the examples of the playground, which a listing can name to get a "run" link: <pre class="occam" data-run="NAME">
  const examples = new Set(
    JSON.parse(await readFile("sandbox/examples/index.json", "utf8").catch(() => "[]")).map((x) => x.name)
  );

  for (const file of pages) {
    const rel = relative(join(SRC, "pages"), file).split("\\").join("/");
    let { meta, body } = parseMeta(await readFile(file, "utf8"), file);
    if (rel === "archive.html") {
      body = body
        .replace("{{paper-list}}", () => paperListHtml(archive.papers, "{{root}}"))
        .replaceAll("{{paper-total}}", String(archive.papers.length));
    }
    for (const m of body.matchAll(/<pre\b[^>]*\bdata-run="([^"]*)"/g)) {
      if (!examples.has(m[1])) throw new Error(`${file}: data-run="${m[1]}" names no example of sandbox/examples/index.json`);
    }
    await emit(rel, render(layout, { rel, meta, body }));
    urls.push(rel === "index.html" ? "" : rel);
  }

  // One page per paper. Prev/next walk the paper's proceedings in WoTUG order,
  // or the hand-picked key papers by year.
  const groups = new Map();
  for (const p of archive.papers) {
    const g = p.proc != null ? `proc:${p.proc}` : "key";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(p);
  }
  for (const [g, list] of groups) {
    if (g !== "key") list.sort((a, b) => a.id - b.id);
    for (const [i, p] of list.entries()) {
      const page = paperPage(p, { ...archive, prev: list[i - 1], next: list[i + 1] });
      await emit(page.rel, render(layout, page));
      urls.push(page.rel);
    }
  }

  const sitemap =
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.sort().map((u) => `  <url><loc>https://occamlang.org/${posix.normalize(u).replace(/^\.$/, "")}</loc></url>`).join("\n") +
    `\n</urlset>\n`;
  await writeFile(join(OUT, "sitemap.xml"), sitemap);
  console.log(`built ${pages.length} pages + ${archive.papers.length} paper pages → ${OUT}/`);
}

build().catch((e) => {
  console.error(e);
  process.exit(1);
});
