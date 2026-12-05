import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { render } from "./diagram-kit.js";
import { icons } from "./diagram-icons.js";
import { logos } from "./diagram-logos.js";
import { buildDiagrams } from "./diagrams.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".md": "text/plain" };

async function serveSite() {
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
      response.writeHead(error.code === "ENOENT" ? 404 : 500);
      response.end(error.code === "ENOENT" ? "Not found" : String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function assertPngDownload(page, directory, figureSelector, filename) {
  const file = join(directory, filename);
  await page.click(`${figureSelector} .diagram-download`);
  let png;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const candidate = await readFile(file);
      if (candidate.length >= 24 && candidate.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) {
        png = candidate;
        break;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(50);
  }
  assert(png, `${filename}: download was not created`);
  await unlink(file);
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), `${filename}: PNG signature`);
  assert.equal(png.toString("ascii", 12, 16), "IHDR", `${filename}: PNG header`);
  const raster = await page.evaluate(async (selector, base64) => {
    const figure = document.querySelector(selector);
    const visible = [...figure.querySelectorAll("img")].filter((image) => getComputedStyle(image).display !== "none");
    if (visible.length !== 1) return { error: `expected one visible diagram, found ${visible.length}` };
    const image = visible[0], saved = new Image();
    saved.src = "data:image/png;base64," + base64;
    await saved.decode();
    const width = image.naturalWidth * 2, height = image.naturalHeight * 2;
    if (saved.naturalWidth !== width || saved.naturalHeight !== height)
      return { error: `expected ${width}x${height}, got ${saved.naturalWidth}x${saved.naturalHeight}` };
    const pixels = (source) => {
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      const context = canvas.getContext("2d");
      context.drawImage(source, 0, 0, width, height);
      return context.getImageData(0, 0, width, height).data;
    };
    const expected = pixels(image), actual = pixels(saved);
    for (let i = 0; i < expected.length; i++) {
      if (expected[i] !== actual[i]) return { error: `pixel byte ${i}: expected ${expected[i]}, got ${actual[i]}` };
    }
    return { width, height };
  }, figureSelector, png.toString("base64"));
  assert(!raster.error, `${filename}: ${raster.error}`);
  assert.equal(png.readUInt32BE(16), raster.width, `${filename}: PNG width`);
  assert.equal(png.readUInt32BE(20), raster.height, `${filename}: PNG height`);
  assert.equal(await page.$eval(`${figureSelector} .diagram-download-status`, (status) => status.textContent), "");
  return createHash("sha256").update(png).digest("hex");
}

async function assertLogoFits(page, provider, label) {
  const problems = await page.evaluate((expected) => {
    const svg = document.querySelector('svg[role="img"]');
    const logos = [...svg.querySelectorAll("g.provider-logo")];
    const providers = Array.isArray(expected) ? expected : expected ? [expected] : [];
    if (logos.length !== providers.length) return [`expected ${providers.length} logos, found ${logos.length}`];
    const problems = [];
    for (const [i, logo] of logos.entries()) {
      if (logo.getAttribute("data-provider") !== providers[i]) problems.push("wrong provider logo");
      if (logo.getAttribute("aria-hidden") !== "true") problems.push("logo should be decorative");
      if (!logo.querySelector("svg path, svg circle, svg rect")) problems.push("missing embedded logo artwork");
      const badge = logo.querySelector(":scope > rect").getBoundingClientRect();
      const canvas = svg.getBoundingClientRect();
      if (badge.left < canvas.left || badge.right > canvas.right || badge.top < canvas.top || badge.bottom > canvas.bottom)
        problems.push("logo is outside the diagram");
      for (const element of svg.querySelectorAll("text, g.card, g.zone")) {
        if (logo.contains(element)) continue;
        const box = element.getBoundingClientRect();
        if (box.width && box.height && badge.left < box.right && box.left < badge.right && badge.top < box.bottom && box.top < badge.bottom)
          problems.push(`logo overlaps ${element.textContent.trim().slice(0, 60)}`);
      }
    }
    return problems;
  }, provider);
  assert.deepEqual(problems, [], `${label}: logo layout`);
}

test("generated diagrams match their Mermaid sources", async () => {
  for (const provider of ["aws", "azure", "gcp"]) {
    const sourceLogo = (await readFile(join(root, provider, "logo.svg"), "utf8"))
      .replaceAll("\r\n", "\n").trim().replace(/^[ \t]*<style\b[^>]*>[\s\S]*?<\/style>[ \t]*\n?/gm, "");
    assert.equal(logos[provider], sourceLogo, `${provider} browser logo needs regeneration`);
  }
  for (const [source, target, spec] of buildDiagrams()) {
      const markdown = await readFile(join(root, source), "utf8");
      const blocks = [...markdown.matchAll(/^```mermaid\s*\r?\n([\s\S]*?)^```\s*$/gm)];
      assert.equal(blocks.length, 1, source);
      const hash = createHash("sha256").update(blocks[0][1].replaceAll("\r\n", "\n")).digest("hex");
      for (const suffix of ["", "-dark"]) {
        const svg = await readFile(join(root, `${target}${suffix}.svg`), "utf8");
        assert(svg.includes(`mermaid-sha256=${hash}`), `${target}${suffix} needs regeneration`);
        assert(svg.includes("<text"), "Diagrams must have native SVG labels");
        assert(!svg.includes("<foreignObject"), "Image diagrams must not depend on HTML labels");
        assert(!svg.includes("<image") && !svg.includes("<style"), "Diagram artwork must be self-contained");
        const theme = suffix ? "dark" : "light";
        const expected = `<!-- Generated by npm run diagrams; mermaid-sha256=${hash} -->\n${render(spec, theme, icons, logos)}`;
        assert.equal(svg.replaceAll("\r\n", "\n"), expected, `${target}${suffix} needs regeneration`);
      }
  }
});

test("diagram labels stay inside their cards and the canvas", { timeout: 60000 }, async () => {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    for (const [, target, spec] of buildDiagrams()) {
        for (const suffix of ["", "-dark"]) {
          const name = `${target}${suffix}.svg`;
          const source = await readFile(join(root, name), "utf8");
          const xmlError = await page.evaluate((markup) =>
            new DOMParser().parseFromString(markup, "image/svg+xml").querySelector("parsererror")?.textContent || "", source);
          assert.equal(xmlError, "", `${name}: invalid SVG`);
          await page.setContent(source);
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
              if (label.closest("g.provider-logo")) continue;
              if (!inside(label.getBBox(), canvas, 16)) bad.push(label.textContent);
            }
            return bad;
          });
          assert.deepEqual(problems, [], `${name}: labels overflow`);
          await assertLogoFits(page, spec.providerLogo || spec.items.filter((item) => item.type === "provider-logo").map((item) => item.provider), name);
        }
    }
    // The site redraws the diagrams for the reader's options; with app.js's
    // squeeze applied, those must fit just the same.
    const variants = [{ ubuntu: false }, { ubuntu: false, idp: "Microsoft Entra ID" },
      { workloads: ["Payroll API", "Customer portal backend", "Reporting jobs", "Billing worker"], ubuntuName: "build-runner-01 (CI)", idp: "PingOne" },
      { workloads: ["A very long workload name, 32 ch", "b", "c", "d", "e", "f", "g"], ubuntu: false, idp: "Amazon Cognito" },
      { workloads: ["Payroll API"], ubuntuName: "Ubuntu jump host with long name" },
      { services: ["Orders database", "Document storage", "App secrets", "Event queue"] },
      { services: ["A very long managed service name", "b", "c", "d", "e"], workloads: ["x", "y", "z", "w", "v"], ubuntu: false },
      { services: ["a", "b", "c", "d", "e", "f"], networks: 1 },
      { workloads: ["Payroll API", "b", "c", "d", "e"], networks: 2 },
      { systemName: "Northstar production platform", summary: "Private services for secure application delivery." },
      { systemName: "W".repeat(52), summary: "W".repeat(90) }];
    for (const options of variants) {
      for (const [, target, spec] of buildDiagrams(options)) {
        for (const theme of ["light", "dark"]) {
          const label = `${target} ${theme} ${JSON.stringify(options)}`;
          const source = render(spec, theme, icons, logos);
          const xmlError = await page.evaluate((markup) =>
            new DOMParser().parseFromString(markup, "image/svg+xml").querySelector("parsererror")?.textContent || "", source);
          assert.equal(xmlError, "", `${label}: invalid SVG`);
          await page.setContent(source);
          const problems = await page.evaluate(() => {
            const svg = document.querySelector("svg"), bad = [];
            for (const label of svg.querySelectorAll("text[data-max]")) {
              const size = parseFloat(label.getAttribute("font-size")) || 12, max = Number(label.getAttribute("data-max"));
              const width = label.hasAttribute("data-heading") ? label.getComputedTextLength() : label.textContent.length * size * 0.58;
              const limit = label.hasAttribute("data-heading") ? max - 4 : max;
              if (width > limit) { label.setAttribute("textLength", limit); label.setAttribute("lengthAdjust", "spacingAndGlyphs"); }
            }
            const inside = (box, outer, pad) => box.x >= outer.x + pad && box.y >= outer.y + 2 &&
              box.x + box.width <= outer.x + outer.width - pad && box.y + box.height <= outer.y + outer.height - 2;
            for (const card of svg.querySelectorAll("g.card, g.zone")) {
              const frame = card.querySelector("rect").getBBox();
              for (const label of card.querySelectorAll("text")) if (!inside(label.getBBox(), frame, 8)) bad.push(label.textContent);
            }
            const canvas = { x: 0, y: 0, width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height };
            for (const label of svg.querySelectorAll("text")) {
              if (!label.closest("g.provider-logo") && !inside(label.getBBox(), canvas, 16)) bad.push(label.textContent);
            }
            const cards = [...svg.querySelectorAll("g.card > rect:first-child")].map((rect) => rect.getBBox());
            cards.forEach((a, i) => cards.slice(i + 1).forEach((b) => {
              const pill = a.height === 40 || b.height === 40;   // the WAF pill sits on the CDN card on purpose
              if (!pill && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) bad.push(`cards overlap at ${a.x},${a.y}`);
            }));
            return { bad, text: svg.textContent };
          });
          assert.deepEqual(problems.bad, [], `${label}: labels overflow`);
          await assertLogoFits(page, spec.providerLogo || spec.items.filter((item) => item.type === "provider-logo").map((item) => item.provider), label);
          if (!target.startsWith("peering/")) {
            const shown = (list) => list.length > 5 ? list.slice(0, 4) : list;
            for (const name of shown(options.workloads ?? [])) assert(problems.text.includes(name), `${label}: shows ${name}`);
            if (options.workloads?.length > 5) assert(problems.text.includes(`+${options.workloads.length - 4} more`), `${label}: counts the rest`);
            if (options.workloads?.length === 5) assert(!problems.text.includes(" more"), `${label}: five workloads fit without a count`);
            for (const name of shown(options.services ?? [])) assert(problems.text.includes(name), `${label}: shows ${name}`);
            if (options.services?.length > 5) assert(problems.text.includes(`+${options.services.length - 4} more`), `${label}: counts the other services`);
            const rows = (problems.text.match(/HQ office|Corp VPN egress|On-call admin/g) || []).length;
            assert.equal(rows, options.networks || 3, `${label}: one allowlist row per network`);
          }
          if (target.includes("/") && !target.startsWith("peering/")) {
            assert.equal(problems.text.includes("Ubuntu 24.04"), options.ubuntu !== false, `${label}: Ubuntu VM shown only when included`);
            if (options.ubuntuName && options.ubuntu !== false) assert(problems.text.includes(options.ubuntuName), label);
          }
          if (options.systemName) assert(problems.text.includes(options.systemName), `${label}: replaces the system title`);
          if (options.summary) assert(problems.text.includes(options.summary), `${label}: replaces the diagram summary`);
          if (target.endsWith("public-edge") && options.idp) assert(problems.text.includes(options.idp), `${label}: names the IdP`);
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test("site diagrams preserve themes, PNG downloads, print, mobile, values, search and error fallback", { timeout: 180000 }, async () => {
  const downloads = await mkdtemp(join(tmpdir(), "perimeter-png-test-"));
  const server = await serveSite();
  const base = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage();
    const downloadSession = await page.target().createCDPSession();
    await downloadSession.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
    const defaultPngs = new Map();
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
        await page.waitForFunction(() => {
          const images = [...document.querySelectorAll("figure.diagram img")];
          return images.length === 4 && images.every((image) => image.complete && image.naturalWidth > 0);
        });
        const info = await page.evaluate(() => ({
          images: [...document.querySelectorAll("figure.diagram img")].map((image) => ({
            loaded: image.complete && image.naturalWidth > 0,
            display: getComputedStyle(image).display,
            alt: image.alt
          })),
          buttons: [...document.querySelectorAll("figure.diagram .diagram-download")].map((button) => ({
            label: button.getAttribute("aria-label"), text: button.textContent, type: button.type
          })),
          overviewCaptionLast: document.querySelector("#overview figure.diagram").lastElementChild.tagName === "FIGCAPTION",
          source: !!document.querySelector("#doc .language-mermaid"),
          toc: document.querySelectorAll("#toc a").length,
          csp: window.cspErrors
        }));
        assert.equal(info.images.length, 4, route);
        assert(info.images.every((image) => image.loaded && image.alt), route);
        assert.deepEqual(info.buttons, [
          { label: "Download shared model diagram as PNG", text: "Download PNG", type: "button" },
          { label: `Download ${{ aws: "AWS", azure: "Azure", gcp: "Google Cloud" }[provider]} ${variant === "edge" ? "public edge app" : "private baseline"} diagram as PNG`, text: "Download PNG", type: "button" }
        ], route);
        assert(info.overviewCaptionLast, "overview figcaption remains the final child");
        assert(!info.source, route);
        assert(info.toc > 5, route);
        assert.deepEqual(info.csp, [], route);
        assert.equal(info.images[2].display, "block");
        assert.equal(info.images[3].display, "none");
        const filename = `perimeter-${provider}-${variant === "edge" ? "public-edge" : "private-baseline"}`;
        defaultPngs.set(`${filename}-light`, await assertPngDownload(page, downloads, "#doc figure.diagram", `${filename}-light.png`));
        if (provider === "aws" && variant === "base") {
          defaultPngs.set("perimeter-overview-light", await assertPngDownload(page, downloads, "#overview figure.diagram", "perimeter-overview-light.png"));
        }
        await page.click("#theme-toggle");
        assert.equal(await page.$eval("#doc .diagram-dark", (image) => getComputedStyle(image).display), "block");
        defaultPngs.set(`${filename}-dark`, await assertPngDownload(page, downloads, "#doc figure.diagram", `${filename}-dark.png`));
        assert.notEqual(defaultPngs.get(`${filename}-light`), defaultPngs.get(`${filename}-dark`), `${route}: theme changes the PNG`);
        if (provider === "aws" && variant === "base") {
          defaultPngs.set("perimeter-overview-dark", await assertPngDownload(page, downloads, "#overview figure.diagram", "perimeter-overview-dark.png"));
          assert.notEqual(defaultPngs.get("perimeter-overview-light"), defaultPngs.get("perimeter-overview-dark"), "overview: theme changes the PNG");
        }
        await page.emulateMediaType("print");
        assert.equal(await page.$eval("#doc .diagram-light", (image) => getComputedStyle(image).display), "block");
        assert.equal(await page.$eval("#doc .diagram-dark", (image) => getComputedStyle(image).display), "none");
        assert.equal(await page.$eval("#doc .diagram-light", (image) => getComputedStyle(image).minWidth), "0px");
        assert.equal(await page.$eval("#doc .diagram-actions", (actions) => getComputedStyle(actions).display), "none");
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
          const control = await page.$eval("#doc figure.diagram", (figure) => {
            figure.scrollLeft = figure.scrollWidth;
            const frame = figure.getBoundingClientRect(), button = figure.querySelector(".diagram-download").getBoundingClientRect();
            return { left: button.left, right: button.right, frameLeft: frame.left, frameRight: frame.right, scroll: figure.scrollLeft };
          });
          assert(control.scroll > 0 && control.left >= control.frameLeft && control.right <= control.frameRight,
            `${route}: PNG button remains visible after horizontal scrolling at ${width}px: ${JSON.stringify(control)}`);
        }
        await page.setViewport({ width: 1280, height: 900 });
        assert.deepEqual(await page.evaluate(() => window.cspErrors), [], `${route}: PNG downloads respect CSP`);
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
        if (inGuide) assert(svg.includes('class="provider-logo" data-provider="aws"'), `${route} keeps its logo with substituted values`);
        for (const value of inGuide ? expected : [mine.cidr1, mine.cidr2]) assert(fit.text.includes(value), `${route} diagram shows ${value}`);
      }
      assert.deepEqual(await page.evaluate(() => window.cspErrors), [], route);
      if (route === "#aws") {
        const light = await assertPngDownload(page, downloads, "#overview figure.diagram", "perimeter-overview-light.png");
        assert.notEqual(light, defaultPngs.get("perimeter-overview-light"), "overview PNG includes personalized networks");
        await page.click("#theme-toggle");
        const dark = await assertPngDownload(page, downloads, "#overview figure.diagram", "perimeter-overview-dark.png");
        assert.notEqual(dark, defaultPngs.get("perimeter-overview-dark"), "dark overview PNG includes personalized networks");
        await page.click("#theme-toggle");
      }
    }
    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({ cidrs: ["10.1.0.0/16", "10.2.0.0/16", "10.3.0.0/16", "10.4.0.0/16", "10.5.0.0/16"] })));
    await page.goto(base + "#gcp", { waitUntil: "networkidle0" });
    await page.reload({ waitUntil: "networkidle0" });
    const five = await page.$eval("#doc", (doc) => ({
      code: [...doc.querySelectorAll("pre code")].filter((c) => !c.closest("details")).map((c) => c.textContent).join("\n"),
      badge: document.getElementById("values-badge").textContent
    }));
    assert.equal(five.badge, "5");
    assert(five.code.includes('ALLOWLIST="10.1.0.0/16,10.2.0.0/16,10.3.0.0/16,10.4.0.0/16,10.5.0.0/16"'), "one-line list holds every network");
    assert(/"10\.4\.0\.0\/16",\s+# Known network 4\n\s*"10\.5\.0\.0\/16",\s+# Known network 5\n\]/.test(five.code), "hcl list grows a line per network");
    assert.equal((five.code.match(/ufw allow proto tcp from 10\.\d\.0\.0\/16 to any port 22/g) || []).length, 5, "ufw rule per network");
    assert(!/203\.0\.113\.0\/24|192\.0\.2\.10\/32/.test(five.code.replace(/ALLOWLIST="[^"]*203\.0\.113\.64[^"]*"/, "")), "no example ranges left");
    await page.waitForFunction(() => [...document.querySelectorAll("#doc figure.diagram img")].every((image) => image.src.startsWith("data:") && image.complete));
    const fiveSvg = await page.$eval("#doc figure.diagram img", (image) => decodeURIComponent(image.src.split(",")[1]));
    assert(fiveSvg.includes("10.3.0.0/16 +2 more") && fiveSvg.includes("Network 1"), "diagram counts the extra networks");

    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({ cidrs: ["10.9.0.0/16"] })));
    await page.goto(base + "#azure", { waitUntil: "networkidle0" });
    await page.reload({ waitUntil: "networkidle0" });
    const one = await page.$eval("#doc", (doc) => [...doc.querySelectorAll("pre code")].filter((c) => !c.closest("details")).map((c) => c.textContent).join("\n"));
    assert(one.includes("--ip-addresses 10.9.0.0/16\n"), "space-separated list shrinks to one");
    assert(/cidrAddress = "10\.9\.0\.0\/16" }\n/.test(one), "last-line pattern used for a single network");
    assert(!one.includes("cidrAddress = \"198.51.100.7/32\""), "removed networks leave the list");
    await page.waitForFunction(() => [...document.querySelectorAll("figure.diagram img")].every((image) => image.src.startsWith("data:") && image.complete));
    for (const selector of ["#doc figure.diagram img", "#overview figure.diagram img"]) {
      const oneSvg = await page.$eval(selector, (image) => decodeURIComponent(image.src.split(",")[1]));
      assert(oneSvg.includes("10.9.0.0/16"), `${selector}: shows the one network`);
      assert(!oneSvg.includes("not used") && !oneSvg.includes("192.0.2.10/32"), `${selector}: no unused network rows`);
    }

    await page.click("#values-open");
    assert.equal(await page.$$eval("#values-fields .field.net", (rows) => rows.length), 1);
    assert(await page.$eval(".net-remove", (b) => b.disabled), "the last network cannot be removed");
    await page.click("#values-add-net");
    await page.type("#val-net-2", "10.9.0.0/16");
    assert(await page.$eval("#val-net-2-msg", (m) => m.textContent.includes("already")), "duplicates are refused");
    await page.click("#val-net-2", { clickCount: 3 });
    await page.type("#val-net-2", "198.51.100.20");
    await page.click("#values-add-net");
    await page.type("#val-net-3", "192.0.2.0/24");
    await page.type("#val-net-3-name", 'Lab "west"');
    assert(await page.$eval("#val-net-3-msg", (m) => m.textContent.includes("letters, digits")), "unsafe names are refused");
    await page.click("#val-net-3-name", { clickCount: 3 });
    await page.type("#val-net-3-name", "Lab \u00b7 west");
    assert(await page.$eval("#val-net-3-msg", (m) => m.textContent.includes("letters, digits")), "network names stay within cloud description characters");
    await page.click("#val-net-3-name", { clickCount: 3 });
    await page.type("#val-net-3-name", "Lab (west)");
    await page.click('.net-remove[aria-label="Remove network 1"]');
    await page.click('#values-form button[type="submit"]');
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("perimeter.values.v1")));
    assert.deepEqual(stored.cidrs, ["198.51.100.20/32", "192.0.2.0/24"]);
    assert.deepEqual(stored.netNames, ["", "Lab (west)"]);
    const named = await page.$eval("#doc", (doc) => [...doc.querySelectorAll("pre code")].filter((c) => !c.closest("details")).map((c) => c.textContent).join("\n"));
    assert(/"192\.0\.2\.0\/24",\s+# Lab \(west\)\n/.test(named), "the name replaces the example's comment");
    await page.waitForFunction(() => [...document.querySelectorAll("#doc figure.diagram img")].every((image) => image.src.startsWith("data:") && image.complete));
    const namedSvg = await page.$eval("#doc figure.diagram img", (image) => decodeURIComponent(image.src.split(",")[1]));
    assert(namedSvg.includes("Lab (west)") && namedSvg.includes("Network 1"), "diagram shows network names");
    await page.click("#values-open");
    assert.equal(await page.$eval("#val-net-2-name", (input) => input.value), "Lab (west)", "names come back into the dialog");
    await page.click("#values-close");

    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({ systemName: "Northstar production platform", summary: "Private services for secure application delivery.", idp: "entra", ubuntu: false, workloads: ["Payroll API", "Billing worker"], services: ["Orders database", "App secrets"] })));
    const docDiagrams = () => page.waitForFunction(() => [...document.querySelectorAll("#doc figure.diagram img")].every((image) => image.src.startsWith("data:") && image.complete));
    const assertPersonalPngs = async (provider, variant) => {
      const filename = `perimeter-${provider}-${variant === "edge" ? "public-edge" : "private-baseline"}`;
      const light = await assertPngDownload(page, downloads, "#doc figure.diagram", `${filename}-light.png`);
      assert.notEqual(light, defaultPngs.get(`${filename}-light`), `${filename}: PNG includes personalized values`);
      await page.click("#theme-toggle");
      const dark = await assertPngDownload(page, downloads, "#doc figure.diagram", `${filename}-dark.png`);
      assert.notEqual(dark, defaultPngs.get(`${filename}-dark`), `${filename}: dark PNG includes personalized values`);
      await page.click("#theme-toggle");
    };
    for (const provider of ["aws", "azure", "gcp"]) {
      await page.goto(base + `#${provider}`, { waitUntil: "networkidle0" });
      await page.reload({ waitUntil: "networkidle0" });
      await docDiagrams();
      const drawn = await page.$$eval("#doc figure.diagram img", (images) => images.map((image) => decodeURIComponent(image.src.split(",")[1])));
      for (const svg of drawn) {
        assert(svg.includes(`class="provider-logo" data-provider="${provider}"`), `${provider} personalized baseline keeps its logo`);
        assert(svg.includes("Northstar production platform"), `${provider} personalized baseline keeps the custom title`);
      }
      await assertPersonalPngs(provider, "base");
    }
    for (const [route, issuer] of [
      ["#aws/edge", '"AuthorizationEndpoint": "https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize"'],
      ["#azure/edge", "--openid-configuration https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration"],
      ["#gcp/edge", '--issuer-uri="https://login.microsoftonline.com/<tenant-id>/v2.0"']]) {
      await page.goto(base + route, { waitUntil: "networkidle0" });
      await page.reload({ waitUntil: "networkidle0" });
      const code = await page.$eval("#doc", (doc) => [...doc.querySelectorAll("pre code")].map((c) => c.textContent).join("\n"));
      assert(code.includes(issuer), `${route} uses the IdP's endpoints`);
      assert(code.includes("# Sign-in IdP: Microsoft Entra ID") && !code.includes("okta.com"), `${route} has no Okta left`);
      if (route === "#azure/edge") assert(code.includes("--provider-name entra"), "provider name follows the IdP");
      await docDiagrams();
      const drawn = await page.$$eval("#doc figure.diagram img", (images) => images.map((image) => [image.alt, decodeURIComponent(image.src.split(",")[1])]));
      for (const [alt, svg] of drawn) {
        const provider = route.slice(1).split("/")[0];
        assert(svg.includes(`class="provider-logo" data-provider="${provider}"`), `${route} personalized edge keeps its logo`);
        assert(svg.includes("Payroll API") && svg.includes("Billing worker") && svg.includes("Microsoft Entra ID"), `${route} diagram shows workloads and IdP`);
        assert(!svg.includes("Ubuntu 24.04") && !alt.includes("Ubuntu"), `${route} leaves the Ubuntu VM out`);
        assert(alt.includes("Private workloads: Payroll API, Billing worker"), `${route} alt text lists workloads`);
        assert(svg.includes("Orders database") && svg.includes("App secrets") && alt.includes("Managed services: Orders database, App secrets"), `${route} diagram lists the managed services`);
        assert(svg.includes("Northstar production platform") && svg.includes("Private services for secure application delivery."), `${route} diagram shows the system name and summary`);
        assert(alt.includes("System: Northstar production platform") && alt.includes("Summary: Private services for secure application delivery."), `${route} alt text describes the custom heading`);
      }
      await assertPersonalPngs(route.slice(1).split("/")[0], "edge");
      assert.deepEqual(await page.evaluate(() => window.cspErrors), [], route);
    }
    await page.click("#values-open");
    assert.equal(await page.$eval("#val-systemName", (input) => input.value), "Northstar production platform");
    assert.equal(await page.$eval("#val-summary", (input) => input.value), "Private services for secure application delivery.");
    assert.equal(await page.$eval("#val-idp", (select) => select.value), "entra");
    assert.equal(await page.$eval("#val-ubuntu", (box) => box.checked), false);
    assert(await page.$eval("#val-ubuntu-name", (input) => input.disabled), "the name waits for the VM to be included");
    assert.equal(await page.$$eval("#values-fields .field.wl", (rows) => rows.length), 4);
    assert.equal(await page.$eval("#val-svc-2", (input) => input.value), "App secrets");
    await page.select("#val-idp", "okta");
    await page.click("#val-systemName", { clickCount: 3 });
    await page.type("#val-systemName", "Project Atlas");
    await page.click("#val-summary", { clickCount: 3 });
    await page.type("#val-summary", "Private data services for engineering.");
    await page.click("#val-ubuntu");
    await page.type("#val-ubuntu-name", "Build runner");
    await page.click("#values-add-wl");
    await page.type("#val-wl-3", "Batch $jobs");
    assert(await page.$eval("#val-wl-3-msg", (m) => m.textContent.includes("letters, digits")), "unsafe workload names are refused");
    await page.click("#val-wl-3", { clickCount: 3 });
    await page.type("#val-wl-3", "Batch jobs");
    await page.click('.net-remove[aria-label="Remove workload 1"]');
    await page.click('.net-remove[aria-label="Remove service 2"]');
    await page.click("#values-add-svc");
    await page.type("#val-svc-2", "Orders database");
    assert(await page.$eval("#val-svc-2-msg", (m) => m.textContent.includes("already in the list")), "duplicate services are refused");
    await page.click("#val-svc-2", { clickCount: 3 });
    await page.type("#val-svc-2", "Pub/Sub \u00b7 events");
    await page.click('#values-form button[type="submit"]');
    const options = await page.evaluate(() => JSON.parse(localStorage.getItem("perimeter.values.v1")));
    assert.deepEqual(options, { systemName: "Project Atlas", summary: "Private data services for engineering.", idp: "okta", ubuntuName: "Build runner", workloads: ["Billing worker", "Batch jobs"], services: ["Orders database", "Pub/Sub \u00b7 events"] });
    await docDiagrams();
    const rerendered = await page.$eval("#doc figure.diagram img", (image) => decodeURIComponent(image.src.split(",")[1]));
    assert(rerendered.includes("Project Atlas") && rerendered.includes("Private data services for engineering.") && rerendered.includes("Build runner") && rerendered.includes("Batch jobs") && rerendered.includes("Pub/Sub \u00b7 events") && !rerendered.includes("Payroll API") && !rerendered.includes("App secrets"), "diagram follows the dialog");
    assert(await page.$eval("#doc", (doc) => [...doc.querySelectorAll(".val")].some((value) => value.textContent === "https://<your-org>.okta.com/oauth2/default")));
    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({ systemName: "W".repeat(52), summary: "W".repeat(90) })));
    await page.reload({ waitUntil: "networkidle0" });
    await docDiagrams();
    const wideHeadings = await page.$$eval("#doc figure.diagram img", (images) => images.map((image) => decodeURIComponent(image.src.split(",")[1])));
    for (const svg of wideHeadings) {
      const probe = await browser.newPage();
      try {
        await probe.setContent(svg);
        const headings = await probe.$$eval("text[data-heading]", (labels) => labels.map((label) => ({
          width: label.getBBox().width, max: Number(label.getAttribute("data-max")), textLength: label.getAttribute("textLength")
        })));
        assert.equal(headings.length, 2, "both personalized headings are present");
        assert(headings.every((heading) => heading.textLength && heading.width <= heading.max + 1),
          `wide personalized headings fit beside the logo: ${JSON.stringify(headings)}`);
        await assertLogoFits(probe, "gcp", "wide personalized headings");
      } finally {
        await probe.close();
      }
    }
    await page.evaluate(() => localStorage.removeItem("perimeter.values.v1"));
    await page.reload({ waitUntil: "networkidle0" });
    assert(await page.$$eval("figure.diagram img", (images) => images.every((image) => image.getAttribute("src").endsWith(".svg"))));
    await page.click("#search-open");
    await page.type("#search-input", "logging");
    await page.waitForFunction(() => document.querySelectorAll("#search-results li").length > 0);
    assert.deepEqual(errors, []);
    await page.close();

    const pending = await browser.newPage();
    const pendingSession = await pending.target().createCDPSession();
    await pendingSession.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
    await pending.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await pending.evaluateOnNewDocument(() => {
      localStorage.setItem("perimeter.values.v1", JSON.stringify({ cidr1: "203.0.113.0/25" }));
      const fetchOriginal = window.fetch;
      window.releaseDiagram = [];
      window.fetch = function (url, options) {
        if (url === "aws/architecture.svg") {
          return new Promise((resolve) => window.releaseDiagram.push(() => resolve(fetchOriginal(url, options))));
        }
        return fetchOriginal(url, options);
      };
    });
    await pending.goto(base + "#aws", { waitUntil: "networkidle0" });
    await pending.waitForFunction(() => window.releaseDiagram.length > 0 && document.querySelector("#doc .diagram-light")?.dataset.diagramUpdating);
    await pending.click("#doc figure.diagram .diagram-download");
    assert.match(await pending.$eval("#doc .diagram-download-status", (status) => status.textContent), /still updating/);
    await assert.rejects(readFile(join(downloads, "perimeter-aws-private-baseline-light.png")), { code: "ENOENT" });
    await pending.evaluate(() => window.releaseDiagram.forEach((release) => release()));
    await pending.waitForFunction(() => {
      const image = document.querySelector("#doc .diagram-light");
      return image.src.startsWith("data:") && image.complete && !image.dataset.diagramUpdating;
    });
    await assertPngDownload(pending, downloads, "#doc figure.diagram", "perimeter-aws-private-baseline-light.png");
    await pending.evaluate(() => { localStorage.removeItem("perimeter.values.v1"); localStorage.removeItem("perimeter.theme"); });
    await pending.close();

    const failedCanvas = await browser.newPage();
    const failedSession = await failedCanvas.target().createCDPSession();
    await failedSession.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
    await failedCanvas.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    const consoleErrors = [];
    failedCanvas.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
    await failedCanvas.goto(base + "#aws", { waitUntil: "networkidle0" });
    await failedCanvas.waitForFunction(() => document.querySelector("#doc .diagram-light")?.naturalWidth > 0);
    await failedCanvas.evaluate(() => {
      const original = HTMLCanvasElement.prototype.toDataURL;
      window.restorePngEncoder = () => { HTMLCanvasElement.prototype.toDataURL = original; };
      HTMLCanvasElement.prototype.toDataURL = () => { throw new Error("Injected PNG encoder failure"); };
    });
    await failedCanvas.click("#doc figure.diagram .diagram-download");
    assert.match(await failedCanvas.$eval("#doc .diagram-download-status", (status) => status.textContent), /Could not create the PNG/);
    assert(consoleErrors.some((message) => message.includes("Could not download diagram as PNG")), "PNG errors are logged");
    await failedCanvas.evaluate(() => window.restorePngEncoder());
    await assertPngDownload(failedCanvas, downloads, "#doc figure.diagram", "perimeter-aws-private-baseline-light.png");
    await failedCanvas.close();

    for (const name of ["architecture.svg", "architecture-dark.svg"]) {
      const failed = await browser.newPage();
      await failed.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
      await failed.setRequestInterception(true);
      failed.on("request", (request) => request.url().endsWith(`/aws/${name}`) ? request.abort() : request.continue());
      await failed.goto(base + "#aws", { waitUntil: "networkidle0" });
      await failed.waitForSelector(".diagram-error");
      assert(await failed.$eval("#doc .language-mermaid", (code) => code.textContent.startsWith("flowchart TB")));
      if (name.includes("-dark")) await failed.click("#theme-toggle");
      await failed.click("#doc figure.diagram .diagram-download");
      assert.match(await failed.$eval("#doc .diagram-download-status", (status) => status.textContent), /could not be loaded/);
      await failed.close();
    }
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(downloads, { recursive: true, force: true });
  }
});

test("peering selects every cloud pair with deep links, values, PNGs, search and fallbacks", { timeout: 120000 }, async () => {
  const server = await serveSite();
  const downloads = await mkdtemp(join(tmpdir(), "perimeter-peering-test-"));
  const base = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage(), errors = [];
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
    const session = await page.target().createCDPSession();
    await session.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
    const settled = (pair) => page.waitForFunction((pair) => {
      const images = [...document.querySelectorAll("#doc figure.diagram img")];
      return images.length === 2 && images.every((image) =>
        image.dataset.src.startsWith(`peering/${pair}`) && image.complete && image.naturalWidth > 0 && !image.dataset.diagramUpdating);
    }, {}, pair);
    await page.goto(base + "#gcp/edge", { waitUntil: "networkidle0" });
    await page.waitForSelector("#doc figure.diagram");
    assert.equal(await page.$eval('.tab[data-p="gcp"]', (button) => button.nextElementSibling.id), "peering-tab");
    await page.click("#peering-tab");
    await settled("aws-azure");
    assert.equal(await page.$eval("#peering-tab", (button) => button.getAttribute("aria-selected")), "true");
    assert(await page.$eval("#variants", (variants) => variants.hidden));
    assert.equal(await page.$eval("#peering-controls", (controls) => controls.hidden), false);
    assert.deepEqual(await page.$$eval("#peering-a option", (options) => options.map((option) => option.value)), ["aws", "azure", "gcp"]);
    assert(await page.$eval('#peering-a option[value="azure"]', (option) => option.disabled));
    assert(await page.$eval('#peering-b option[value="aws"]', (option) => option.disabled));

    await page.select("#peering-b", "gcp");
    await settled("aws-gcp");
    assert.equal(await page.evaluate(() => location.hash), "#peering/aws-gcp");
    await page.select("#peering-a", "azure");
    await settled("azure-gcp");
    await page.goBack();
    await settled("aws-gcp");
    assert.deepEqual(await page.$$eval(".peering-choice select", (selects) => selects.map((select) => select.value).sort()), ["aws", "gcp"]);
    await page.goForward();
    await settled("azure-gcp");
    await page.select("#peering-b", "aws");
    await settled("aws-azure");
    assert.deepEqual(await page.$$eval(".peering-choice select", (selects) => selects.map((select) => select.value)), ["azure", "aws"]);
    await page.click('.tab[data-p="gcp"]');
    await page.waitForFunction(() => location.hash === "#gcp/edge" && !!document.querySelector('#doc img[src="gcp/public-edge.svg"]'));
    assert.equal(await page.$eval("#variants", (variants) => variants.hidden), false);
    await page.click("#peering-tab");
    await settled("aws-azure");

    const pairs = ["aws-azure", "aws-gcp", "azure-gcp"], defaults = new Map();
    for (const pair of pairs) {
      await page.goto(base + "#peering/" + pair, { waitUntil: "networkidle0" });
      await settled(pair);
      assert.deepEqual(await page.$$eval(".peering-choice select", (selects) => selects.map((select) => select.value).sort()), pair.split("-").sort());
      assert(await page.$eval("#doc", (doc) => /not native|not.*native/s.test(doc.textContent)));
      assert(await page.$eval("#doc", (doc) => doc.textContent.includes("10.0.0.0/16") && /overlap/.test(doc.textContent)));
      assert.equal(await page.$$eval("#doc .tasks input", (boxes) => boxes.length), 9);
      const status = await page.$eval("#peering-status", (status) => status.textContent);
      assert(status.includes(`${pair.startsWith("aws") ? 4 : 2} configured IPsec tunnels`));
      for (const theme of ["light", "dark"]) {
        if (theme === "dark") await page.click("#theme-toggle");
        const key = `perimeter-peering-${pair}-${theme}`;
        defaults.set(key, await assertPngDownload(page, downloads, "#doc figure.diagram", `${key}.png`));
      }
      await page.emulateMediaType("print");
      assert.equal(await page.$eval("#peering-controls", (controls) => getComputedStyle(controls).display), "none");
      assert.equal(await page.$eval("#doc .diagram-actions", (actions) => getComputedStyle(actions).display), "none");
      assert.equal(await page.$eval("#doc .diagram-light", (image) => getComputedStyle(image).display), "block");
      assert(await page.$eval("#print-meta", (meta) => meta.textContent.includes("peering")));
      await page.emulateMediaType("screen");
      await page.click("#theme-toggle");
      for (const width of [320, 390]) {
        await page.setViewport({ width, height: 900 });
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${pair} fits ${width}px`);
        const controls = await page.$$eval(".peering-choice select", (selects) => selects.map((select) => {
          const box = select.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth;
        }));
        assert(controls.every(Boolean), `${pair}: selectors fit ${width}px`);
      }
      await page.setViewport({ width: 1280, height: 900 });
      assert.deepEqual(await page.evaluate(() => window.cspErrors), [], pair);
    }

    await page.goto(base + "#peering/azure-gcp/6-enable-logs-and-verify", { waitUntil: "networkidle0" });
    await page.reload({ waitUntil: "networkidle0" });
    await settled("azure-gcp");
    await page.waitForFunction(() => document.activeElement.id === "6-enable-logs-and-verify");
    assert.equal(await page.$eval('#toc a[data-id="6-enable-logs-and-verify"]', (a) => a.getAttribute("href")),
      "#peering/azure-gcp/6-enable-logs-and-verify");

    await page.evaluate(() => localStorage.setItem("perimeter.values.v1", JSON.stringify({
      systemName: "Intercloud backbone", summary: "Private API connectivity.", awsRegion: "ap-southeast-2",
      azLocation: "australiaeast", gcpRegion: "australia-southeast1", cidrs: ["10.222.0.0/16"],
      ubuntu: false, workloads: ["Do not insert this workload"], services: ["Do not replace VPN services"]
    })));
    for (const pair of pairs) {
      await page.goto(base + "#peering/" + pair, { waitUntil: "networkidle0" });
      await page.reload({ waitUntil: "networkidle0" });
      await settled(pair);
      const images = await page.$$eval("#doc figure.diagram img", (images) => images.map((image) => [image.alt, decodeURIComponent(image.src.split(",")[1])]));
      for (const [alt, svg] of images) {
        assert(svg.includes("Intercloud backbone") && svg.includes("Private API connectivity."), pair);
        assert(alt.includes("Intercloud backbone") && !alt.includes("Do not insert"), pair);
        assert(!svg.includes("Do not insert") && !svg.includes("Do not replace") && !svg.includes("10.222.0.0/16"), pair);
        for (const provider of pair.split("-")) assert(svg.includes(`class="provider-logo" data-provider="${provider}"`), pair);
        if (pair.includes("aws")) assert(svg.includes("ap-southeast-2"), pair);
        if (pair.includes("azure")) assert(svg.includes("australiaeast"), pair);
        if (pair.includes("gcp")) assert(svg.includes("australia-southeast1"), pair);
      }
      assert(await page.$eval("#doc", (doc) => !doc.textContent.includes("10.222.0.0/16")), "peering address plan is not overwritten by admin allowlists");
      for (const theme of ["light", "dark"]) {
        if (theme === "dark") await page.click("#theme-toggle");
        const key = `perimeter-peering-${pair}-${theme}`;
        const hash = await assertPngDownload(page, downloads, "#doc figure.diagram", `${key}.png`);
        assert.notEqual(hash, defaults.get(key), `${key}: PNG contains the updated diagram`);
      }
      await page.click("#theme-toggle");
      assert.deepEqual(await page.evaluate(() => window.cspErrors), [], pair);
    }
    await page.click("#values-open");
    await page.click("#val-systemName", { clickCount: 3 });
    await page.type("#val-systemName", "Updated peering");
    await page.click('#values-form button[type="submit"]');
    await settled("azure-gcp");
    assert(await page.$eval("#doc .diagram-light", (image) => decodeURIComponent(image.src).includes("Updated peering")));
    await page.click("#search-open");
    await page.type("#search-input", "APIPA");
    await page.waitForSelector('#search-results a[href^="#peering/"]');
    await page.click('#search-results a[href^="#peering/"]');
    await page.waitForFunction(() => location.hash.startsWith("#peering/") && !document.getElementById("search-dialog").open);
    await settled(await page.evaluate(() => location.hash.split("/")[1]));
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.cspErrors), []);
    await page.evaluate(() => { localStorage.removeItem("perimeter.values.v1"); localStorage.removeItem("perimeter.theme"); });
    await page.close();

    const failed = await browser.newPage();
    await failed.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await failed.setRequestInterception(true);
    failed.on("request", (request) => /\/peering\/aws-gcp(?:-dark)?\.svg$|\/peering\/aws-azure\.md$/.test(request.url())
      ? request.abort() : request.continue());
    await failed.goto(base + "#peering/aws-gcp", { waitUntil: "networkidle0" });
    await failed.waitForSelector("#doc .diagram-error");
    assert(await failed.$eval("#doc .language-mermaid", (code) => code.textContent.includes("HA VPN + Cloud Router")));
    await failed.click("#doc .diagram-download");
    assert.match(await failed.$eval("#doc .diagram-download-status", (status) => status.textContent), /could not be loaded/);
    await failed.goto(base + "#peering/aws-azure", { waitUntil: "networkidle0" });
    await failed.waitForFunction(() => document.querySelector("#doc .notice")?.textContent.includes("peering/aws-azure.md"));
    await failed.click('.tab[data-p="azure"]');
    await failed.waitForFunction(() => document.querySelector("#doc h1")?.textContent.startsWith("Azure"));
    await failed.close();
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(downloads, { recursive: true, force: true });
  }
});
