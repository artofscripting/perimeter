import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".md": "text/plain" };

test("generated diagrams match their Mermaid sources", async () => {
  for (const provider of ["", "aws", "azure", "gcp"]) {
    for (const target of provider ? ["architecture", "public-edge"] : ["architecture"]) {
      const source = target === "public-edge" ? "public-edge.md" : "README.md";
      const markdown = await readFile(join(root, provider, source), "utf8");
      const blocks = [...markdown.matchAll(/^```mermaid\s*\r?\n([\s\S]*?)^```\s*$/gm)];
      assert.equal(blocks.length, 1, `${provider} ${source}`);
      const hash = createHash("sha256").update(blocks[0][1].replaceAll("\r\n", "\n")).digest("hex");
      for (const suffix of ["", "-dark"]) {
        const svg = await readFile(join(root, provider, `${target}${suffix}.svg`), "utf8");
        assert(svg.includes(`mermaid-sha256=${hash}`), `${provider} ${target}${suffix} needs regeneration`);
        assert(svg.includes("<text"), "Diagrams must have native SVG labels");
        assert(!svg.includes("<foreignObject"), "Image diagrams must not depend on HTML labels");
      }
    }
  }
});

test("diagram labels stay inside their cards and the canvas", { timeout: 60000 }, async () => {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    for (const provider of ["", "aws", "azure", "gcp"]) {
      for (const target of provider ? ["architecture", "public-edge"] : ["architecture"]) {
        for (const suffix of ["", "-dark"]) {
          const name = join(provider, `${target}${suffix}.svg`);
          await page.setContent(await readFile(join(root, name), "utf8"));
          const problems = await page.evaluate(() => {
            const svg = document.querySelector("svg");
            const bad = [];
            const inside = (box, outer, pad) => box.x >= outer.x + pad && box.y >= outer.y + 2 &&
              box.x + box.width <= outer.x + outer.width - pad && box.y + box.height <= outer.y + outer.height - 2;
            for (const card of svg.querySelectorAll("g.card, g.zone")) {
              const frame = card.querySelector("rect").getBBox();
              for (const label of card.querySelectorAll("text")) {
                if (!inside(label.getBBox(), frame, 8)) bad.push(label.textContent);
              }
            }
            const canvas = { x: 0, y: 0, width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height };
            for (const label of svg.querySelectorAll("text[data-max]")) {
              if (label.getBBox().width > Number(label.getAttribute("data-max"))) bad.push(label.textContent);
            }
            for (const label of svg.querySelectorAll("text")) {
              if (!inside(label.getBBox(), canvas, 16)) bad.push(label.textContent);
            }
            return bad;
          });
          assert.deepEqual(problems, [], `${name}: labels overflow`);
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test("site diagrams preserve themes, print, mobile, values, search and error fallback", { timeout: 120000 }, async () => {
  const server = createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!file.startsWith(root + sep)) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }
    try {
      const body = await readFile(file);
      response.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
      response.end(body);
    } catch (error) {
      if (error.code !== "ENOENT") {
        response.writeHead(500);
        response.end(String(error));
        return;
      }
      response.writeHead(404);
      response.end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
      window.cspErrors = [];
      document.addEventListener("securitypolicyviolation", (event) => window.cspErrors.push(event.violatedDirective));
    });
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" }
    ]);
    await page.setViewport({ width: 1280, height: 900 });
    for (const provider of ["aws", "azure", "gcp"]) {
      for (const variant of ["base", "edge"]) {
        const route = `#${provider}${variant === "edge" ? "/edge" : ""}`;
        await page.goto(base + route, { waitUntil: "networkidle0" });
        await page.waitForSelector("#doc figure.diagram");
        const info = await page.evaluate(() => ({
          images: [...document.querySelectorAll("figure.diagram img")].map((image) => ({
            loaded: image.complete && image.naturalWidth > 0,
            display: getComputedStyle(image).display,
            alt: image.alt
          })),
          source: !!document.querySelector("#doc .language-mermaid"),
          toc: document.querySelectorAll("#toc a").length,
          csp: window.cspErrors
        }));
        assert.equal(info.images.length, 4, route);
        assert(info.images.every((image) => image.loaded && image.alt), route);
        assert(!info.source, route);
        assert(info.toc > 5, route);
        assert.deepEqual(info.csp, [], route);
        assert.equal(info.images[2].display, "block");
        assert.equal(info.images[3].display, "none");
        await page.click("#theme-toggle");
        assert.equal(await page.$eval("#doc .diagram-dark", (image) => getComputedStyle(image).display), "block");
        await page.emulateMediaType("print");
        assert.equal(await page.$eval("#doc .diagram-light", (image) => getComputedStyle(image).display), "block");
        assert.equal(await page.$eval("#doc .diagram-dark", (image) => getComputedStyle(image).display), "none");
        assert.equal(await page.$eval("#doc .diagram-light", (image) => getComputedStyle(image).minWidth), "0px");
        await page.emulateMediaType("screen");
        await page.click("#theme-toggle");
        for (const width of [320, 390]) {
          await page.setViewport({ width, height: 900 });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const layout = await page.evaluate(() => ({
            width: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            overflow: [...document.querySelectorAll("body *")].filter((element) => {
              const rect = element.getBoundingClientRect();
              return rect.width > 0 && rect.right > innerWidth + 1;
            }).slice(0, 8).map((element) => ({ tag: element.tagName, class: String(element.className), width: element.getBoundingClientRect().width }))
          }));
          assert(layout.scrollWidth <= layout.width, `${route} overflows at ${width}px: ${JSON.stringify(layout)}`);
        }
        await page.setViewport({ width: 1280, height: 900 });
      }
    }
    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({ cidr1: "203.0.113.0/25" })));
    await page.goto(base + "#aws/base/reference-architecture", { waitUntil: "networkidle0" });
    await page.reload({ waitUntil: "networkidle0" });
    assert(await page.$eval("#doc", (doc) => [...doc.querySelectorAll(".val")].some((value) => value.textContent === "203.0.113.0/25")));
    assert(await page.$eval("#doc details", (details) => details.textContent.includes("203.0.113.0/24")));
    const mine = { cidr1: "203.0.113.0/25", cidr2: "100.100.100.100/32", awsRegion: "ap-southeast-2", host: "portal.long-example-name.example.org" };
    await page.evaluate((v) => localStorage.setItem("perimeter.values.v1", JSON.stringify(v)), mine);
    for (const [route, expected] of [["#aws", [mine.cidr1, mine.cidr2, mine.awsRegion, "192.0.2.10/32"]], ["#aws/edge", [mine.host, mine.awsRegion]]]) {
      await page.goto(base + route, { waitUntil: "networkidle0" });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForFunction(() => [...document.querySelectorAll("figure.diagram img")].every((image) => image.src.startsWith("data:") && image.complete));
      const sources = await page.$$eval("figure.diagram img", (images) => images.map((image) =>
        [!!image.closest("#doc"), decodeURIComponent(image.src.split(",")[1])]));
      assert.equal(sources.length, 4, route);
      for (const [inGuide, svg] of sources) {
        const probe = await browser.newPage();
        await probe.setContent(svg);
        const fit = await probe.evaluate(() => {
          const svg = document.querySelector("svg"), bad = [];
          for (const label of svg.querySelectorAll("text[data-max]")) {
            const box = label.getBBox(), max = Number(label.getAttribute("data-max"));
            if (box.width > max + 1) bad.push(label.textContent);
          }
          return { text: svg.textContent, bad };
        });
        await probe.close();
        assert.deepEqual(fit.bad, [], `${route}: personalized labels overflow`);
        for (const value of inGuide ? expected : [mine.cidr1, mine.cidr2]) assert(fit.text.includes(value), `${route} diagram shows ${value}`);
      }
      assert.deepEqual(await page.evaluate(() => window.cspErrors), [], route);
    }
    await page.evaluate(() => localStorage.removeItem("perimeter.values.v1"));
    await page.reload({ waitUntil: "networkidle0" });
    assert(await page.$$eval("figure.diagram img", (images) => images.every((image) => image.getAttribute("src").endsWith(".svg"))));
    await page.click("#search-open");
    await page.type("#search-input", "logging");
    await page.waitForFunction(() => document.querySelectorAll("#search-results li").length > 0);
    assert.deepEqual(errors, []);
    await page.close();

    for (const name of ["architecture.svg", "architecture-dark.svg"]) {
      const failed = await browser.newPage();
      await failed.setRequestInterception(true);
      failed.on("request", (request) => request.url().endsWith(`/aws/${name}`) ? request.abort() : request.continue());
      await failed.goto(base + "#aws", { waitUntil: "networkidle0" });
      await failed.waitForSelector(".diagram-error");
      assert(await failed.$eval("#doc .language-mermaid", (code) => code.textContent.startsWith("flowchart TB")));
      await failed.close();
    }
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
