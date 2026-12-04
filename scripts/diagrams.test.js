import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { render } from "./diagram-kit.js";
import { icons } from "./diagram-icons.js";
import { buildDiagrams } from "./diagrams.js";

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
    // The site redraws the diagrams for the reader's options; with app.js's
    // squeeze applied, those must fit just the same.
    const variants = [{ ubuntu: false }, { ubuntu: false, idp: "Microsoft Entra ID" },
      { workloads: ["Payroll API", "Customer portal backend", "Reporting jobs", "Billing worker"], ubuntuName: "build-runner-01 (CI)", idp: "PingOne" },
      { workloads: ["A very long workload name, 32 ch", "b", "c", "d", "e", "f", "g"], ubuntu: false, idp: "Amazon Cognito" },
      { workloads: ["Payroll API"], ubuntuName: "Ubuntu jump host with long name" },
      { services: ["Orders database", "Document storage", "App secrets", "Event queue"] },
      { services: ["A very long managed service name", "b", "c", "d", "e"], workloads: ["x", "y", "z", "w", "v"], ubuntu: false },
      { systemName: "Northstar production platform", summary: "Private services for secure application delivery." }];
    for (const options of variants) {
      for (const [, target, spec] of buildDiagrams(options).slice(1)) {
        await page.setContent(render(spec, "dark", icons));
        const problems = await page.evaluate(() => {
          const svg = document.querySelector("svg"), bad = [];
          for (const label of svg.querySelectorAll("text[data-max]")) {
            const size = parseFloat(label.getAttribute("font-size")) || 12, max = Number(label.getAttribute("data-max"));
            if (label.textContent.length * size * 0.58 > max) { label.setAttribute("textLength", max); label.setAttribute("lengthAdjust", "spacingAndGlyphs"); }
          }
          const inside = (box, outer, pad) => box.x >= outer.x + pad && box.y >= outer.y + 2 &&
            box.x + box.width <= outer.x + outer.width - pad && box.y + box.height <= outer.y + outer.height - 2;
          for (const card of svg.querySelectorAll("g.card, g.zone")) {
            const frame = card.querySelector("rect").getBBox();
            for (const label of card.querySelectorAll("text")) if (!inside(label.getBBox(), frame, 8)) bad.push(label.textContent);
          }
          const canvas = { x: 0, y: 0, width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height };
          for (const label of svg.querySelectorAll("text")) if (!inside(label.getBBox(), canvas, 16)) bad.push(label.textContent);
          const cards = [...svg.querySelectorAll("g.card > rect:first-child")].map((rect) => rect.getBBox());
          cards.forEach((a, i) => cards.slice(i + 1).forEach((b) => {
            const pill = a.height === 40 || b.height === 40;   // the WAF pill sits on the CDN card on purpose
            if (!pill && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) bad.push(`cards overlap at ${a.x},${a.y}`);
          }));
          return { bad, text: svg.textContent };
        });
        const label = `${target} ${JSON.stringify(options)}`;
        assert.deepEqual(problems.bad, [], `${label}: labels overflow`);
        assert.equal(problems.text.includes("Ubuntu 24.04"), options.ubuntu !== false, `${label}: Ubuntu VM shown only when included`);
        for (const name of (options.workloads ?? []).slice(0, 3)) assert(problems.text.includes(name), `${label}: shows ${name}`);
        if (options.workloads?.length > 4) assert(problems.text.includes(`+${options.workloads.length - 3} more`), `${label}: counts the rest`);
        for (const name of (options.services ?? []).slice(0, 3)) assert(problems.text.includes(name), `${label}: shows ${name}`);
        if (options.services?.length > 4) assert(problems.text.includes(`+${options.services.length - 3} more`), `${label}: counts the other services`);
        if (options.systemName) assert(problems.text.includes(options.systemName), `${label}: replaces the system title`);
        if (options.summary) assert(problems.text.includes(options.summary), `${label}: replaces the diagram summary`);
        if (options.ubuntuName && options.ubuntu !== false) assert(problems.text.includes(options.ubuntuName), label);
        if (target.endsWith("public-edge") && options.idp) assert(problems.text.includes(options.idp), `${label}: names the IdP`);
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
        assert(svg.includes("Payroll API") && svg.includes("Billing worker") && svg.includes("Microsoft Entra ID"), `${route} diagram shows workloads and IdP`);
        assert(!svg.includes("Ubuntu 24.04") && !alt.includes("Ubuntu"), `${route} leaves the Ubuntu VM out`);
        assert(alt.includes("Private workloads: Payroll API, Billing worker"), `${route} alt text lists workloads`);
        assert(svg.includes("Orders database") && svg.includes("App secrets") && alt.includes("Managed services: Orders database, App secrets"), `${route} diagram lists the managed services`);
        assert(svg.includes("Northstar production platform") && svg.includes("Private services for secure application delivery."), `${route} diagram shows the system name and summary`);
        assert(alt.includes("System: Northstar production platform") && alt.includes("Summary: Private services for secure application delivery."), `${route} alt text describes the custom heading`);
      }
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
