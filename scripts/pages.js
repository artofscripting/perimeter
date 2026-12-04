// Generates a plain HTML copy of every guide, plus sitemap.xml.
//
// The site itself renders the Markdown in the browser behind "#" addresses,
// which search engines and readers without JavaScript cannot follow. These
// pages hold the same text at an address of their own. The Markdown stays the
// single source: run `npm run pages` after editing a guide, and `npm test`
// fails until the copies match.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked } from "marked";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://artofscripting.github.io/perimeter/";
const REPO = "https://github.com/artofscripting/perimeter";

// [Markdown source, generated page, interactive address, short name, diagram]
export const guides = [
  ["aws/README.md", "aws/index.html", "#aws", "AWS baseline", "architecture"],
  ["aws/public-edge.md", "aws/public-edge.html", "#aws/edge", "AWS public edge", "public-edge"],
  ["azure/README.md", "azure/index.html", "#azure", "Azure baseline", "architecture"],
  ["azure/public-edge.md", "azure/public-edge.html", "#azure/edge", "Azure public edge", "public-edge"],
  ["gcp/README.md", "gcp/index.html", "#gcp", "Google Cloud baseline", "architecture"],
  ["gcp/public-edge.md", "gcp/public-edge.html", "#gcp/edge", "Google Cloud public edge", "public-edge"],
  ["peering/aws-azure.md", "peering/aws-azure.html", "#peering/aws-azure", "AWS + Azure peering", "aws-azure"],
  ["peering/aws-gcp.md", "peering/aws-gcp.html", "#peering/aws-gcp", "AWS + Google Cloud peering", "aws-gcp"],
  ["peering/azure-gcp.md", "peering/azure-gcp.html", "#peering/azure-gcp", "Azure + Google Cloud peering", "azure-gcp"],
];

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plain = (html) => html.replace(/<[^>]+>/g, "")
  .replace(/&(amp|lt|gt|quot|#39);/g, (m, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name]);
// the same rule as slugify() in assets/app.js, which follows GitHub's
const slugify = (text) => text.toLowerCase().trim().replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-").replace(/-+/g, "-");
const address = (page) => SITE + page.replace(/index\.html$/, "");

/* Links between guides point at the Markdown files, so they work on GitHub.
   Here they have to point at the generated pages instead. Folders and source
   files (the Terraform modules) have no page of their own, so those go to
   the repository. */
function pageLink(href, folder) {
  if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return href;
  const [path, fragment] = href.split("#");
  let target = path;
  if (/(^|\/)README\.md$/.test(path)) target = path.replace(/README\.md$/, "") || "./";
  else if (/\.md$/.test(path)) target = path.replace(/\.md$/, ".html");
  else if (path.endsWith("/") || !/\.[a-z0-9]+$/i.test(path)) target = `${REPO}/tree/main/${posix.join(folder, path)}`;
  else if (!/\.(html|svg|png)$/.test(path)) target = `${REPO}/blob/main/${posix.join(folder, path)}`;
  return target + (fragment ? "#" + fragment : "");
}

function renderGuide(markdown, diagram, name, folder) {
  const seen = {};
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      heading(text, level) {
        let id = slugify(plain(text));
        if (!id) return `<h${level}>${text}</h${level}>\n`;
        if (seen[id] != null) id += "-" + ++seen[id]; else seen[id] = 0;
        return `<h${level} id="${id}">${text}</h${level}>\n`;
      },
      link(href, title, text) {
        return `<a href="${escapeHtml(pageLink(href, folder))}"${title ? ` title="${escapeHtml(title)}"` : ""}>${text}</a>`;
      },
      code(code, language) {
        if (language !== "mermaid") return false;
        const alt = escapeHtml(`${name}: architecture diagram. A text version follows.`);
        return `<figure class="diagram"><img class="diagram-light" src="${diagram}.svg" alt="${alt}">` +
          `<img class="diagram-dark" src="${diagram}-dark.svg" alt="${alt}"></figure>\n`;
      },
    },
  });
  return marked.parse(markdown);
}

function page([source, target, hash, name, diagram]) {
  const markdown = readFileSync(join(root, source), "utf8").replaceAll("\r\n", "\n");
  const body = renderGuide(markdown, diagram, name, dirname(source));
  const title = plain((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(body) || [, name])[1]).trim();
  const first = plain((/<\/h1>\s*<p>([\s\S]*?)<\/p>/.exec(body) || [, ""])[1]).replace(/\s+/g, " ").trim();
  const description = first.length > 200 ? first.slice(0, 197).replace(/\s+\S*$/, "") + "..." : first;
  const here = dirname(target);
  const others = guides.map(([, other, , label]) => {
    const [folder, file] = other.split("/");
    const href = (folder === here ? "" : "../" + folder + "/") + (file === "index.html" ? (folder === here ? "./" : "") : file);
    return other === target ? `<strong>${escapeHtml(label)}</strong>` : `<a href="${href}">${escapeHtml(label)}</a>`;
  }).join(" &middot; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <!-- Generated by npm run pages from ${source}. Edit the Markdown, not this file. -->
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(title)} | Perimeter</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${address(target)}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Perimeter">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${address(target)}">
  <meta property="og:image" content="${SITE}assets/social.png">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='22' fill='%232563eb'/><path d='M50 16 L80 28 V52 C80 72 66 82 50 86 C34 82 20 72 20 52 V28 Z' fill='none' stroke='white' stroke-width='7' stroke-linejoin='round'/></svg>">
  <script src="../assets/theme.js"></script>
  <link rel="stylesheet" href="../assets/styles.css">
</head>
<body class="plain-page">
  <header class="site-header">
    <div class="wrap">
      <a class="brand" href="../">Peri<span>meter</span></a>
      <nav class="site-nav">
        <a href="../${hash}">Interactive guide</a>
        <a href="https://github.com/artofscripting/perimeter" class="gh" rel="noopener">GitHub</a>
      </nav>
    </div>
  </header>
  <main>
    <section class="guide">
      <div class="wrap">
        <p class="plain-note">This is the plain version of the guide. The
          <a href="../${hash}">interactive guide</a> adds search, tickable checklists, copy buttons and
          commands rewritten with your own values.</p>
        <article class="markdown-body">
${body}        </article>
        <nav class="plain-guides" aria-label="All guides"><strong>All guides:</strong> ${others}</nav>
      </div>
    </section>
  </main>
</body>
</html>
`;
}

export function buildPages() {
  const files = guides.map((guide) => [guide[1], page(guide)]);
  const urls = [SITE, ...guides.map(([, target]) => address(target))];
  files.push(["sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((url) => `  <url><loc>${url}</loc></url>`).join("\n")}
</urlset>
`]);
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = buildPages();
  for (const [target, text] of files) writeFileSync(join(root, target), text);
  console.log(`Generated ${files.length - 1} plain guide pages and sitemap.xml.`);
}
