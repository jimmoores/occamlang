// Research archive: turns the paper catalogue (src/assets/data/papers.js and
// wotug.js) into one static page per paper plus a server-rendered list for
// archive.html, so search engines see every paper without running JavaScript.
//
// The merge rules here must match the client-side script in src/pages/archive.html.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";

const SITE = "https://occamlang.org/";

export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "");
// same function as paperPage() in archive.html
export const slug = (p) =>
  (p.year + "-" + p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).slice(0, 80).replace(/-$/, "");
const isLocal = (u) => !/^https?:/.test(u);

export async function loadPapers(dataDir) {
  const window = {};
  for (const f of ["papers.js", "wotug.js"]) {
    vm.runInNewContext(await readFile(join(dataDir, f), "utf8"), { window }, { filename: f });
  }
  const procs = window.WOTUG_PROCS || {};
  const procName = (id) => (procs[id] ? procs[id].title.replace(/^Proceedings of /, "") : "WoTUG");

  const curated = (window.OCCAM_PAPERS || []).map((p) => ({
    year: p.year, authors: p.authors, title: p.title, venue: p.venue, topics: p.topics || [],
    links: { ...p.links }, note: p.note || "", abstract: "", key: true, proc: null, id: null, pages: null,
  }));
  const byTitle = Object.fromEntries(curated.map((p) => [norm(p.title), p]));
  const papers = curated.slice();
  for (const w of window.WOTUG_PAPERS || []) {
    const links = { ...(w.l || {}), "WoTUG record": "https://www.wotug.org/paperdb/show_pap.php?f=1&num=" + w.id };
    const dup = byTitle[norm(w.t)];
    if (dup) {
      for (const k of Object.keys(links)) if (!dup.links[k]) dup.links[k] = links[k];
      Object.assign(dup, { abstract: dup.abstract || w.x || "", proc: w.p, id: w.id, pages: w.n || null });
      continue;
    }
    papers.push({
      year: w.y || procs[w.p]?.year || 0, authors: w.a || "", title: w.t,
      venue: procName(w.p) + (w.n ? ", " + w.n + " pp." : ""), topics: w.k || [], links,
      note: "", abstract: w.x || "", key: false, proc: w.p, id: w.id, pages: w.n || null,
    });
  }
  for (const p of papers) p.page = p.id != null ? `papers/wotug/${p.id}.html` : `papers/key/${slug(p)}.html`;
  const seen = new Set();
  for (const p of papers) {
    if (seen.has(p.page)) throw new Error(`duplicate paper page ${p.page}`);
    seen.add(p.page);
  }
  papers.sort((a, b) => a.year - b.year || b.key - a.key || a.title.localeCompare(b.title));
  return { papers, procs, procName };
}

const authorList = (a) => String(a).split(/\s*,\s*|\s+and\s+/).map((s) => s.trim()).filter(Boolean);

function bibtex(p, procs) {
  const first = authorList(p.authors)[0] || "anon";
  const surname = first.split(/[\s.]+/).filter(Boolean).pop().normalize("NFD").replace(/[^A-Za-z]/g, "");
  const word = (p.title.toLowerCase().match(/[a-z]{4,}/) || ["paper"])[0];
  const proc = p.proc != null ? procs[p.proc] : null;
  const f = [["title", `{${p.title}}`], ["author", authorList(p.authors).join(" and ")], ["year", p.year]];
  if (proc) {
    f.push(["booktitle", proc.title]);
    if (proc.ed) f.push(["editor", authorList(proc.ed).join(" and ")]);
  } else if (p.venue) f.push(["howpublished", p.venue]);
  f.push(["url", SITE + p.page]);
  const body = f.filter(([, v]) => v).map(([k, v]) => `  ${k.padEnd(12)}= {${v}}`).join(",\n");
  return `@${proc ? "inproceedings" : "misc"}{${surname.toLowerCase()}${p.year}${word},\n${body}\n}`;
}

// Mirrored files first (they are what readers want), then external links.
function orderedLinks(p) {
  const ks = Object.keys(p.links);
  return [...ks.filter((k) => isLocal(p.links[k])), ...ks.filter((k) => !isLocal(p.links[k]))];
}

/** One paper → { rel, meta, head, body } for the site layout. */
export function paperPage(p, ctx) {
  const { procs, procName, prev, next } = ctx;
  const root = "../../";
  const proc = p.proc != null ? procs[p.proc] : null;
  const venue = proc ? procName(p.proc) : p.venue;
  const linkHref = (u) => (isLocal(u) ? root + u : u);
  const pdf = ["Paper (PDF)", "PDF"].map((k) => p.links[k]).find((u) => u && isLocal(u) && u.endsWith(".pdf"));

  const desc = p.abstract
    ? p.abstract.length > 200 ? p.abstract.slice(0, 197).replace(/\s+\S*$/, "") + "…" : p.abstract
    : `${p.title}, by ${p.authors || "unknown authors"} (${p.year || "n.d."}). ${venue}.`;

  const head = [
    `<meta name="citation_title" content="${esc(p.title)}">`,
    ...authorList(p.authors).map((a) => `<meta name="citation_author" content="${esc(a)}">`),
    p.year ? `<meta name="citation_publication_date" content="${p.year}">` : "",
    proc ? `<meta name="citation_conference_title" content="${esc(proc.title)}">` : "",
    p.abstract ? `<meta name="citation_abstract" content="${esc(p.abstract)}">` : "",
    pdf ? `<meta name="citation_pdf_url" content="${SITE + pdf}">` : "",
    `<meta property="og:type" content="article">`,
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org", "@type": "ScholarlyArticle",
      headline: p.title.slice(0, 110), name: p.title,
      author: authorList(p.authors).map((name) => ({ "@type": "Person", name })),
      datePublished: p.year ? String(p.year) : undefined,
      isPartOf: venue ? { "@type": "PublicationIssue", name: proc ? proc.title : venue } : undefined,
      abstract: p.abstract || undefined, url: SITE + p.page, keywords: p.topics.join(", ") || undefined,
    }).replace(/</g, "\\u003c")}</script>`,
  ].filter(Boolean).join("\n  ");

  const rows = [
    ["Authors", esc(p.authors || "Unknown")],
    ["Year", p.year || "Unknown"],
    ["Published in", esc(proc ? proc.title : p.venue) + (proc?.sub && proc.sub !== proc.title ? `<br><span class="muted">${esc(proc.sub)}</span>` : "")],
    proc?.ed ? ["Editors", esc(proc.ed)] : null,
    p.pages ? ["Length", `${p.pages} pages`] : null,
    p.topics.length ? ["Topics", p.topics.map((t) => `<span class="tag">${esc(t)}</span>`).join("")] : null,
  ].filter(Boolean);

  const links = orderedLinks(p).map((k) =>
    `<a class="btn ${isLocal(p.links[k]) ? "" : "ghost "}small" href="${esc(linkHref(p.links[k]))}">${esc(k)} →</a>`).join("\n        ");

  const pn = (q, rel) => q
    ? `<a href="${root}${q.page}" rel="${rel}">${rel === "prev" ? "← " : ""}${esc(q.title)}${rel === "next" ? " →" : ""}</a>`
    : "<span></span>";

  const body = `
<header class="page-head">
  <div class="wrap">
    <span class="kicker"><a href="${root}archive.html#papers">Archive</a> · ${esc(venue)}</span>
    <h1>${esc(p.title)}</h1>
    <p class="lede">${esc(p.authors)}${p.year ? ` · ${p.year}` : ""}</p>
  </div>
</header>

<div class="wrap paper-page">
  <dl class="paper-meta">
    ${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("\n    ")}
  </dl>
  ${p.note ? `<p class="note">${esc(p.note)}</p>` : ""}
  ${p.abstract ? `<section class="prose"><h2>Abstract</h2><p>${esc(p.abstract)}</p></section>` : ""}
  ${links ? `<section><h2>Read</h2>
      <div class="btn-row">
        ${links}
      </div>
      ${orderedLinks(p).some((k) => isLocal(p.links[k])) ? `<p class="muted small">Files are a preservation copy of those published by WoTUG. <a href="${root}archive.html#mirror">About the mirror</a>.</p>` : ""}
    </section>` : ""}
  <section>
    <h2>Cite</h2>
    <pre class="code">${esc(bibtex(p, procs))}</pre>
  </section>
  ${prev || next ? `<nav class="lesson-nav" aria-label="${proc ? "Elsewhere in these proceedings" : "Other key papers"}">${pn(prev, "prev")}${pn(next, "next")}</nav>` : ""}
</div>
`;
  return { rel: p.page, root, head, body, meta: { fullTitle: `${p.title} — occam research archive`, description: desc, section: "archive" } };
}

/** Static <li> list for archive.html; the client script replaces it with the filterable view. */
export function paperListHtml(papers, root) {
  return papers.map((p) => {
    const files = orderedLinks(p).filter((k) => isLocal(p.links[k]))
      .map((k) => `<a href="${esc(root + p.links[k])}">${esc(k)} →</a>`).join("");
    return `<li class="paper${p.key ? " key" : ""}"><div class="yr">${p.year || ""}</div><div>` +
      `<div class="t"><a href="${root}${p.page}">${esc(p.title)}</a>${p.key ? ' <span class="tag key-tag">key</span>' : ""}</div>` +
      `<div class="a">${esc(p.authors)}${p.authors ? " · " : ""}<span class="v">${esc(p.venue)}</span></div>` +
      (files ? `<div class="pl">${files}</div>` : "") + `</div></li>`;
  }).join("\n");
}
