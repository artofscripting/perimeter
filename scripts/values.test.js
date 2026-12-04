import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".md": "text/plain" };

async function serveSite() {
  const server = createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
    try {
      if (!file.startsWith(root + sep)) throw Object.assign(new Error("Forbidden"), { code: "ENOENT" });
      response.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
      response.end(await readFile(file));
    } catch (error) {
      response.writeHead(404);
      response.end("Not found");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

/* What a guide shows once it has settled: the addresses in its commands (the
   text diagrams inside <details> are left alone by design) and in its diagram. */
async function addresses(page, base, hash) {
  await page.goto(base + hash, { waitUntil: "networkidle0" });
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForFunction(() => document.querySelector("#doc h1") &&
    ![...document.querySelectorAll("#doc figure.diagram img")].some((image) => image.dataset.diagramUpdating));
  return page.evaluate(() => {
    const code = [...document.querySelectorAll("#doc code")].filter((el) => !el.closest("details:not(.src)"))
      .map((el) => el.textContent).join("\n");
    const image = document.querySelector("#doc .diagram-light");
    const diagram = image.src.startsWith("data:") ? decodeURIComponent(image.src) : "";
    const prefixes = (text) => [...new Set((text.match(/(?<![\d.])\d+\.\d+(?=\.\d+\.\d+)/g) || []))].sort();
    return { code: prefixes(code), diagram: prefixes(diagram), marked: document.querySelectorAll("#doc .val").length };
  });
}

test("a cloud's network range moves its own guides and diagrams, and nothing else", { timeout: 120000 }, async () => {
  const server = await serveSite();
  const base = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    await page.evaluate(() => localStorage.setItem("perimeter.values.v1",
      JSON.stringify({ azNet: "10.20.0.0/16", gcpNet: "172.20.0.0/16" })));

    const azure = await addresses(page, base, "#azure");
    assert(!azure.code.includes("10.0") && azure.code.includes("10.20"), "Azure baseline commands move to 10.20");
    assert(!azure.diagram.includes("10.0") && azure.diagram.includes("10.20"), "Azure baseline diagram moves to 10.20");
    assert(azure.marked > 0, "moved addresses are highlighted");

    const azureEdge = await addresses(page, base, "#azure/edge");
    assert(!azureEdge.code.includes("10.0") && azureEdge.code.includes("10.20"), "Azure edge commands move the app network");
    assert(azureEdge.code.includes("10.1") && azureEdge.diagram.includes("10.1"), "the edge network keeps 10.1");

    const gcp = await addresses(page, base, "#gcp");
    assert(!gcp.code.includes("10.0") && gcp.code.includes("172.20"), "Google Cloud baseline moves to 172.20");
    assert(gcp.code.includes("10.10"), "the managed-services range is left alone");
    assert(gcp.diagram.includes("172.20") && !gcp.diagram.includes("10.0"), "Google Cloud diagram moves to 172.20");

    const aws = await addresses(page, base, "#aws");
    assert(aws.code.includes("10.0") && !aws.code.includes("10.20") && !aws.code.includes("172.20"), "AWS keeps its own range");
    assert.equal(aws.marked, 0, "nothing is highlighted in a guide no value applies to");

    // the dialog accepts a private /16 and explains what it refuses
    await page.click("#values-open");
    const verdict = async (text) => {
      await page.$eval("#val-awsNet", (input) => { input.value = ""; });
      await page.type("#val-awsNet", text);
      return page.$eval("#val-awsNet-msg", (message) => message.textContent);
    };
    assert.match(await verdict("10.1.0.0/16"), /edge network/);
    assert.match(await verdict("8.8.0.0/16"), /private range/);
    assert.match(await verdict("10.0.0.0/24"), /\/16/);
    assert.match(await verdict("10.30"), /10\.30\.0\.0\/16/);
    assert.equal(await verdict("192.168.0.0/16"), "");
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

test("the peering guides take each cloud's region and network range", { timeout: 120000 }, async () => {
  const server = await serveSite();
  const base = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true });
    const page = await browser.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const store = (values) => page.evaluate((values) => localStorage.setItem("perimeter.values.v1", JSON.stringify(values)), values);

    // untouched, a guide shows its own address plan and highlights nothing
    const plain = await addresses(page, base, "#peering/azure-gcp");
    assert(plain.code.includes("10.20") && plain.code.includes("10.40") && plain.marked === 0);

    await store({ gcpNet: "172.20.0.0/16", awsRegion: "eu-west-1", gcpRegion: "europe-west4" });
    const azureGcp = await addresses(page, base, "#peering/azure-gcp");
    assert(azureGcp.code.includes("172.20") && !azureGcp.code.includes("10.40"), "Google Cloud's range replaces the guide's 10.40");
    assert(azureGcp.code.includes("10.20"), "Azure keeps the guide's range while it has none of its own");
    assert(azureGcp.diagram.includes("172.20") && !azureGcp.diagram.includes("10.40"), "the peering diagram follows");
    assert(await page.$eval("#doc", (doc) => doc.textContent.includes("REGION=europe-west4")), "the region fills the commands");
    assert.equal(await page.$eval("#values-note", (note) => note.hidden), false, "the note about active values shows on peering guides");
    assert(!(await page.$eval("#peering-status", (status) => status.textContent)).includes("must differ"));

    const awsGcp = await addresses(page, base, "#peering/aws-gcp");
    assert(awsGcp.code.includes("10.0") && awsGcp.code.includes("172.20") && !awsGcp.code.includes("10.40"));
    assert(await page.$eval("#doc", (doc) => doc.textContent.includes("AWS_DEFAULT_REGION=eu-west-1")));
    // link-local tunnel addresses are never part of a network range
    assert(awsGcp.code.includes("169.254"));

    // two clouds given the same range: the guide says so instead of showing a broken plan quietly
    await store({ awsNet: "10.20.0.0/16" });
    await addresses(page, base, "#peering/aws-azure");
    assert.match(await page.$eval("#peering-status", (status) => status.textContent), /10\.20\.0\.0\/16: they must differ/);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
