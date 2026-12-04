// Writes perimeter.html: every guide in one self-contained file, for reading
// offline or sending as an attachment. Styles, diagrams, logos and the
// Terraform sources are embedded; the file loads nothing from anywhere.
// The Markdown stays the single source: run `npm run single` to rebuild, and
// `npm test` fails while the committed copy is out of date.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked } from "marked";
import { guides } from "./pages.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "https://github.com/artofscripting/perimeter";
const read = (file) => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plain = (html) => html.replace(/<[^>]+>/g, "")
  .replace(/&(amp|lt|gt|quot|#39);/g, (m, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name]);
const slugify = (text) => text.toLowerCase().trim().replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-").replace(/-+/g, "-");
const dataUri = (file) => "data:image/svg+xml;base64," + Buffer.from(read(file)).toString("base64");

// Each guide gets a short key; its headings become "<key>--<slug>".
const keyOf = (source) => source.replace(/\/README\.md$/, "").replace(/\/public-edge\.md$/, "-edge").replace(/\.md$/, "").replace("/", "-");
const bySource = new Map(guides.map((g) => [g[0], g]));
const SOURCE = /\.(tf|hcl|example)$/;

// The Terraform files a guide links to are shown in full after it.
function sourcesIn(folder) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = posix.join(dir, name);
      if (name.startsWith(".")) continue;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else if (SOURCE.test(name)) out.push(path);
    }
  };
  if (existsSync(join(root, folder))) walk(folder);
  return out;
}
const srcId = (path) => "src-" + path.replace(/[^\w]+/g, "-");

function link(href, folder) {
  if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(href)) return href;
  if (href.startsWith("#")) return null;                       // handled by the caller, which knows the guide
  const [path, fragment] = href.split("#");
  const target = posix.normalize(posix.join(folder, path));
  if (bySource.has(target)) return "#" + keyOf(target) + "--" + (fragment || "top");
  if (/\.md$/.test(target)) return `${REPO}/blob/main/${target}`;
  if (SOURCE.test(target) && existsSync(join(root, target))) return "#" + srcId(target);
  if (path.endsWith("/") && existsSync(join(root, target))) return "#" + srcId(target.replace(/\/$/, ""));
  return `${REPO}/tree/main/${target}`;
}

function renderGuide([source, , , name, diagram]) {
  const folder = dirname(source).replaceAll("\\", "/");
  const key = keyOf(source), seen = {}, heads = [];
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      heading(text, level) {
        let id = slugify(plain(text));
        if (seen[id] != null) id += "-" + ++seen[id]; else seen[id] = 0;
        if (level === 2 || level === 3) heads.push([level, id, plain(text)]);
        return `<h${level} id="${key}--${id}">${text}</h${level}>\n`;
      },
      link(href, title, text) {
        const to = href.startsWith("#") ? "#" + key + "--" + href.slice(1) : link(href, folder);
        const outside = /^https?:/.test(to) ? ' target="_blank" rel="noopener"' : "";
        return `<a href="${escapeHtml(to)}"${title ? ` title="${escapeHtml(title)}"` : ""}${outside}>${text}</a>`;
      },
      html(html) {
        // the logo at the top of each guide
        return html.replace(/src="(?:\.\/)?([\w./-]+\.svg)"/g, (m, file) => `src="${dataUri(posix.join(folder, file))}"`);
      },
      code(code, language) {
        if (language !== "mermaid") return false;
        const alt = escapeHtml(`${name}: architecture diagram. A text version follows.`);
        const base = posix.join(folder, diagram);
        return `<figure class="diagram"><img class="diagram-light" src="${dataUri(base + ".svg")}" alt="${alt}">` +
          `<img class="diagram-dark" src="${dataUri(base + "-dark.svg")}" alt="${alt}"></figure>\n`;
      },
    },
  });
  const body = marked.parse(read(source));
  const title = plain((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(body) || [, name])[1]).trim();

  // the Terraform module(s) this guide links to, in full
  // the baseline guides carry terraform/, the edge guides terraform-edge/
  const module = source.endsWith("README.md") ? "terraform" : source.endsWith("public-edge.md") ? "terraform-edge" : null;
  const folders = module ? [posix.join(folder, module)] : [];
  let sources = "";
  for (const dir of folders) {
    const files = sourcesIn(dir);
    if (!files.length) continue;
    sources += `<section class="sources" id="${srcId(dir)}"><h3>Source: <code>${escapeHtml(dir)}/</code></h3>\n` +
      files.map((file) => // The link target sits inside the hidden part, so following a link to it
      // opens the file (browsers expand a closed <details> holding the target).
      `<details class="src"><summary><code>${escapeHtml(file)}</code></summary>` +
        `<pre id="${srcId(file)}"><code>${escapeHtml(read(file))}</code></pre></details>`).join("\n") + "</section>\n";
  }
  return { key, name, title, heads, html: body, sources };
}

/* The whole file. `today` is the only thing that changes from one build to the
   next, so the test passes it in and compares the rest. */
export function buildSingle(today = new Date().toISOString().slice(0, 10)) {
  const rendered = guides.map(renderGuide);
  const css = read("assets/styles.css");

  const toc = rendered.map((g) => `<li><a href="#${g.key}--top">${escapeHtml(g.name)}</a></li>`).join("\n");
  const sections = rendered.map((g) => {
    const nav = g.heads.filter(([level]) => level === 2)
      .map(([, id, text]) => `<a href="#${g.key}--${id}">${escapeHtml(text)}</a>`).join("");
    return `<section class="guide-part" id="${g.key}--top">
    <nav class="part-toc" aria-label="${escapeHtml(g.name)}: sections"><strong>${escapeHtml(g.name)}</strong>${nav}</nav>
    <article class="markdown-body">
  ${g.html}${g.sources}  </article>
    <p class="back"><a href="#contents">&uarr; All guides</a></p>
  </section>`;
  }).join("\n");

  const html = `<!DOCTYPE html>
  <html lang="en">
  <head>
  <meta charset="UTF-8">
  <!-- Generated by npm run single from the guides' Markdown. Everything is embedded;
       this file makes no requests. -->
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>Perimeter: locked-down cloud reference architectures</title>
  <style>
  ${css}
  /* ---------- single-file layout ---------- */
  .single .cover { padding: 56px 0 24px; }
  .single .cover h1 { font-size: 2.4rem; line-height: 1.15; color: var(--heading); margin: 6px 0 14px; letter-spacing: -.5px; }
  .single .cover .lede { max-width: 760px; color: var(--muted); font-size: 1.08rem; }
  .single .cover .meta { color: var(--muted); font-size: .9rem; }
  .single #contents ol { columns: 2; column-gap: 40px; padding-left: 1.2em; line-height: 2; }
  @media (max-width: 700px) { .single #contents ol { columns: 1; } }
  .single .guide-part { border-top: 1px solid var(--border); padding: 36px 0 20px; }
  .single .part-toc { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: .88rem; margin: 0 0 28px;
    padding: 12px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
  .single .part-toc strong { flex-basis: 100%; color: var(--heading); }
  .single .part-toc a, .single .back a { color: var(--muted); }
  .single .markdown-body { max-width: 960px; }
  .single .sources { margin-top: 40px; }
  .single details.src { border: 1px solid var(--border); border-radius: 8px; margin: 8px 0; background: var(--surface); }
  .single details.src > summary { cursor: pointer; padding: 8px 12px; }
  .single details.src pre { margin: 0; border-radius: 0 0 8px 8px; max-height: 70vh; overflow: auto; }
  .single .back { margin: 24px 0 0; font-size: .9rem; }
  @media print {
    .single .part-toc, .single .back { display: none; }
    .single .guide-part { break-before: page; border-top: 0; }
    .single details.src > pre { max-height: none; }
  }
  </style>
  </head>
  <body class="single">
  <main class="wrap">
    <header class="cover">
      <p class="eyebrow">Cloud perimeter reference architectures</p>
      <h1>One VPC. A known IP allowlist. Everything private.</h1>
      <p class="lede">Step-by-step guides for a locked-down environment on AWS, Azure and Google Cloud:
        a fully private baseline and a public edge for each cloud, and private VPN connections
        between any two. CLI, console and Terraform throughout.</p>
      <p class="meta">Built ${today} from <a href="${REPO}" target="_blank" rel="noopener">${REPO.replace("https://", "")}</a>.
        The interactive site, with search, tickable checklists and commands rewritten with your own values, is at
        <a href="https://artofscripting.github.io/perimeter/" target="_blank" rel="noopener">artofscripting.github.io/perimeter</a>.</p>
      <figure class="diagram">
        <img class="diagram-light" src="${dataUri("architecture.svg")}" alt="Shared model: a known-IP allowlist feeds one VPC of private assets reached over private endpoints; the public internet is unreachable.">
        <img class="diagram-dark" src="${dataUri("architecture-dark.svg")}" alt="Shared model: a known-IP allowlist feeds one VPC of private assets reached over private endpoints; the public internet is unreachable.">
        <figcaption>The shared model across all three clouds.</figcaption>
      </figure>
    </header>
    <nav id="contents" aria-label="Contents">
      <h2>Contents</h2>
      <ol>
  ${toc}
      </ol>
      <p class="meta">Replace the placeholder ranges (<code>203.0.113.0/24</code>, <code>198.51.100.7/32</code>,
        <code>192.0.2.10/32</code>) with your real office, VPN and admin ranges before applying anything.
        Guides, commands and code are released under the MIT License, provided as-is.</p>
    </nav>
  ${sections}
    <footer class="site-footer"><p><strong>Trademarks.</strong> AWS and the AWS logo are trademarks of Amazon.com, Inc. or its
      affiliates; Microsoft Azure and the Azure logo are trademarks of the Microsoft group of companies; Google Cloud and the
      Google Cloud logo are trademarks of Google LLC. The badges here are simplified representations for identification only.</p></footer>
  </main>
  </body>
  </html>
  `;
  return html;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const html = buildSingle();
  writeFileSync(join(root, "perimeter.html"), html);
  console.log(`Wrote perimeter.html: ${guides.length} guides, ${(html.length / 1024 / 1024).toFixed(1)} MB.`);
}
