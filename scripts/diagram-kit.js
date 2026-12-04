// Runs in Node (scripts/index.js) and in the browser (scripts/diagram-browser.js),
// so it has no imports: the caller passes the Material Design icons it needs.

const base = {
  light: {
    bg: "#f7f9fc", title: "#0f172a", subtitle: "#5a6472", card: "#ffffff", cardStroke: "#d5deea",
    row: "#f1f5f9", zone: "#eef2f7", zoneStroke: "#d5deea", zoneText: "#334155", text: "#1a202c",
    muted: "#5a6472", faint: "#64748b", allow: "#2f855a", private: "#64748b", danger: "#e53e3e",
    dangerFill: "#fef2f2", dangerText: "#b91c1c", wafFill: "#fef3c7", wafStroke: "#d97706",
    wafText: "#92400e", neutralStroke: "#64748b", neutralChip: "#334155", shadow: 0.08, tint: 0.05
  },
  dark: {
    bg: "#131a24", title: "#e6edf3", subtitle: "#9aa7b8", card: "#1b2430", cardStroke: "#2b3647",
    row: "#222d3d", zone: "#171f2b", zoneStroke: "#273040", zoneText: "#cbd5e1", text: "#e6edf3",
    muted: "#9aa7b8", faint: "#8b98a9", allow: "#48bb78", private: "#8b98a9", danger: "#f56565",
    dangerFill: "#2d1215", dangerText: "#fca5a5", wafFill: "#33250a", wafStroke: "#f59e0b",
    wafText: "#fbbf24", neutralStroke: "#94a3b8", neutralChip: "#475569", shadow: 0.4, tint: 0.07
  }
};

const accents = {
  aws: { light: ["#ff9900", "#b45309", "#232f3e"], dark: ["#ff9900", "#fbbf24", "#37475a"] },
  azure: { light: ["#0078d4", "#0b5394", "#0b3d6b"], dark: ["#2b88d8", "#7cc0f5", "#1e5a96"] },
  gcp: { light: ["#1a73e8", "#174ea6", "#174ea6"], dark: ["#4c8df6", "#8ab4f8", "#1f4f9e"] },
  shared: { light: ["#6366f1", "#4338ca", "#334155"], dark: ["#818cf8", "#a5b4fc", "#475569"] }
};

const font = "Segoe UI, Helvetica, Arial, sans-serif";
const mono = "Cascadia Mono, Consolas, Menlo, monospace";

const esc = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (value) => Number(value.toFixed(2));
export const textWidth = (text, size, bold = false) => [...text].length * size * (bold ? 0.58 : 0.53);

function icon(icons, name, x, y, size, color) {
  const data = icons[name];
  if (!data) throw new Error(`Unknown Material Design icon: ${name}`);
  return `<svg x="${n(x)}" y="${n(y)}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${data.body.replaceAll("currentColor", color)}</svg>`;
}

// `value` is a string or a list of [text, field?, color?, weight?] runs. A run with a
// field is one of the site's "your values"; the site swaps the reader's value into it
// and squeezes the label (textLength) if the result would be wider than `max`.
function text(x, y, value, { size = 12, weight, color, anchor, family, spacing, max, heading } = {}) {
  const runs = typeof value === "string" ? esc(value) : value.map(([run, field, fill, bold]) =>
    `<tspan${field ? ` data-field="${field}"` : ""}${fill ? ` fill="${fill}"` : ""}${bold ? ` font-weight="${bold}"` : ""}>${esc(run)}</tspan>`).join("");
  return `<text x="${n(x)}" y="${n(y)}" font-size="${size}"${weight ? ` font-weight="${weight}"` : ""}${family ? ` font-family="${family}"` : ""}${spacing ? ` letter-spacing="${spacing}"` : ""}${anchor ? ` text-anchor="${anchor}"` : ""}${max ? ` data-max="${Math.floor(max)}"` : ""}${heading ? ' data-heading="true"' : ""} fill="${color}">${runs}</text>`;
}

// Node height for a title, `lines` detail rows and an optional tag/note row.
export const nodeHeight = (lines, footer) => 66 + 18 * Math.max(lines - 1, 0) + (footer ? 22 : 0);
const ROW_STEP = 48;   // each allowlist row: the network's name over its range
export const allowlistHeight = (rows, footers) => 104 + rows * ROW_STEP + (footers - 1) * 18;

function roundedPath(points, radius = 10) {
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1], [x, y] = points[i], [nx, ny] = points[i + 1];
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const a = [x - Math.sign(x - px) * r, y - Math.sign(y - py) * r];
    const b = [x + Math.sign(nx - x) * r, y + Math.sign(ny - y) * r];
    d += ` L${a[0]},${a[1]} Q${x},${y} ${b[0]},${b[1]}`;
  }
  const last = points.at(-1);
  return `${d} L${last[0]},${last[1]}`;
}

export function render(spec, theme, icons, logos) {
  const c = base[theme];
  const [accent, accentText, chip] = accents[spec.accent][theme];
  const edgeColor = { allow: c.allow, private: c.private, public: accent, blocked: c.danger };
  const out = [];
  const edges = [];
  const logo = spec.providerLogo && logos?.[spec.providerLogo];
  if (spec.providerLogo && !logo) throw new Error(`Unknown provider logo: ${spec.providerLogo}`);
  const bodyOffset = spec.bodyOffset ?? 0, height = spec.height + bodyOffset;
  const logoX = spec.width - 200, headingMax = logoX - 40 - 16;
  const maxHeading = (max) => logo ? Math.min(max ?? headingMax, headingMax) : max;

  const card = (x, y, w, h, body, { stroke = c.cardStroke, width = 1.5, fill = c.card, tint } = {}) =>
    `<g class="card"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${fill}" stroke="${stroke}" stroke-width="${width}" filter="url(#shadow)"/>${tint ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${accent}" fill-opacity="${tint}"/>` : ""}${body}</g>`;
  const providerBadge = (provider, x, y) => {
    if (!logos?.[provider]) throw new Error(`Unknown provider logo: ${provider}`);
    const artwork = logos[provider].replace(/^<svg\b/, `<svg x="${x + 10}" y="${y + 6}" width="140" height="52"`);
    return `<g class="provider-logo" data-provider="${esc(provider)}" aria-hidden="true"><rect x="${x}" y="${y}" width="160" height="64" rx="12" fill="#ffffff" stroke="${c.cardStroke}" stroke-width="1.5"/>${artwork}</g>`;
  };

  out.push(`<rect width="${spec.width}" height="${height}" fill="${c.bg}"/>`);
  out.push(text(40, 46, spec.title, { size: 24, weight: 700, color: c.title, max: maxHeading(spec.titleMax), heading: !!logo || spec.measureHeadings }));
  out.push(text(40, 72, spec.subtitle, { size: 14, color: c.subtitle, max: maxHeading(spec.subtitleMax), heading: !!logo || spec.measureHeadings }));
  if (logo) out.push(providerBadge(spec.providerLogo, logoX, 16));
  if (bodyOffset) out.push(`<g transform="translate(0 ${bodyOffset})">`);

  for (const item of spec.items) {
    const { x, y, w } = item;
    switch (item.type) {
      case "provider-logo":
        out.push(providerBadge(item.provider, x, y));
        break;
      case "boundary": {
        const neutral = item.tone === "neutral";
        const stroke = neutral ? c.neutralStroke : accent;
        const chipWidth = Math.ceil(textWidth(item.label, 13.5, true)) + 34;
        out.push(`<rect x="${x}" y="${y}" width="${w}" height="${item.h}" rx="18" fill="${stroke}" fill-opacity="${c.tint}" stroke="${stroke}" stroke-width="2" stroke-dasharray="9 6"/>`);
        out.push(`<rect x="${x}" y="${y}" width="${chipWidth}" height="34" rx="12" fill="${neutral ? c.neutralChip : chip}"/>`);
        out.push(text(x + 17, y + 22.5, item.label, { size: 13.5, weight: 700, color: "#ffffff" }));
        if (item.badge) {
          const bw = Math.ceil(textWidth(item.badge, 11, true)) + 26;
          out.push(`<rect x="${x + w - bw - 14}" y="${y + 9}" width="${bw}" height="24" rx="12" fill="${c.dangerFill}" stroke="${c.danger}"/>`);
          out.push(text(x + w - bw / 2 - 14, y + 25, item.badge, { size: 11, weight: 700, color: c.dangerText, anchor: "middle" }));
        }
        if (item.meta) {
          const runs = item.meta.flatMap(([label, value, field], i) =>
            [[(i ? "  ·  " : "") + label + " "], [value, field, accentText, 700]]);
          out.push(text(x + w - 18, y + 23, runs, { size: 12, color: c.muted, anchor: "end", max: x + w - 18 - Math.max(x + chipWidth + 18, item.metaFrom ?? 0) }));
        }
        break;
      }
      case "zone":
        out.push(`<g class="zone"><rect x="${x}" y="${y}" width="${w}" height="${item.h}" rx="14" fill="${c.zone}" stroke="${c.zoneStroke}" stroke-width="1.5"/>${text(x + 18, y + 26, item.label, { size: 13, weight: 700, color: c.zoneText })}</g>`);
        break;
      case "node": {
        const footer = item.tag || item.note;
        const h = item.h ?? nodeHeight(item.lines.length, footer);
        if (h < nodeHeight(item.lines.length, footer)) throw new Error(`${item.title}: node too short`);
        const highlight = item.tone === "accent" || item.tone === "tint";
        const iconColor = highlight ? accent : c.faint;
        const titleSize = item.titleSize ?? 15;
        // fit: true, or "title" / "lines" / "footer": the parts holding reader text, squeezed by the site if too wide
        const fit = (part) => (item.fit === true || item.fit === part) && w - 64;
        let body = `<rect x="${x + 14}" y="${y + 14}" width="28" height="28" rx="8" fill="${iconColor}" fill-opacity="0.15"/>${icon(icons, item.icon, x + 18, y + 18, 20, iconColor)}`;
        body += text(x + 54, y + 33, item.title, { size: titleSize, weight: 700, color: c.text, max: fit("title") });
        item.lines.forEach((line, i) => { body += text(x + 54, y + 55 + i * 18, line, { color: c.muted, max: fit("lines") }); });
        if (footer) body += text(x + 54, y + 55 + (item.lines.length - 1) * 18 + 22, footer, item.tag
          ? { size: 11.5, weight: 700, color: accentText, max: fit("footer") } : { size: 11.5, color: c.faint, max: fit("footer") });
        out.push(card(x, y, w, h, body, highlight
          ? { stroke: accent, width: item.tone === "tint" ? 2 : 1.75, tint: item.tone === "tint" ? c.tint * 1.6 : 0 } : {}));
        break;
      }
      case "allowlist": {
        const h = allowlistHeight(item.rows.length, item.footer.length);
        let body = text(x + 20, y + 32, item.heading, { size: 13, weight: 700, color: accentText, spacing: 1.2 });
        body += text(x + 20, y + 51, item.sub, { size: 11.5, color: c.muted });
        item.rows.forEach(([key, value, field], i) => {
          const ry = y + 64 + i * ROW_STEP;
          body += `<rect x="${x + 16}" y="${ry}" width="${w - 32}" height="${ROW_STEP - 6}" rx="8" fill="${c.row}" stroke="${c.cardStroke}"/>`;
          body += text(x + 28, ry + 17, [[key, field && `${field}-label`]], { size: 11.5, weight: 600, color: c.muted, max: w - 56 });
          body += text(x + 28, ry + 34, [[value, field]], { size: 12.5, color: c.text, family: mono, max: w - 56 });
        });
        item.footer.forEach((line, i) => {
          body += text(x + 20, y + 64 + item.rows.length * ROW_STEP + 20 + i * 18, line, { size: 12, weight: 600, color: accentText });
        });
        out.push(card(x, y, w, h, body, { stroke: accent, width: 2 }));
        break;
      }
      case "internet": {
        const h = 62;
        let body = icon(icons, "earth", x + 16, y + 19, 24, c.danger);
        body += text(x + 52, y + 27, item.title, { size: 14, weight: 700, color: c.dangerText });
        body += text(x + 52, y + 46, item.sub, { size: 11.5, color: c.dangerText });
        out.push(`<g class="card"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${c.dangerFill}" stroke="${c.danger}" stroke-width="1.5" stroke-dasharray="6 4"/>${body}</g>`);
        edges.push({ kind: "blocked", points: [[item.to[0], y + h], item.to] });
        break;
      }
      case "pill": {
        const styles = {
          users: [c.card, c.neutralStroke, c.text, "account-group"],
          waf: [c.wafFill, c.wafStroke, c.wafText, "shield-check"]
        }[item.tone];
        const h = item.h ?? 40;
        const [hostPrefix, host, hostField] = item.host ?? [];
        const titleWidth = textWidth(item.text, 13, true);
        const width = 28 + titleWidth + (item.host ? 10 + textWidth(hostPrefix + host, 13) : 0);
        const start = x + (w - width) / 2, hostX = start + 28 + titleWidth + 10;
        out.push(`<g class="card"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${styles[0]}" stroke="${styles[1]}" stroke-width="1.5"/>${icon(icons, styles[3], start, y + h / 2 - 10, 20, styles[2])}${text(start + 28, y + h / 2 + 4.5, item.text, { size: 13, weight: 700, color: styles[2] })}${item.host ? text(hostX, y + h / 2 + 4.5, [[hostPrefix], [host, hostField]], { size: 13, color: c.muted, max: x + w - 20 - hostX }) : ""}</g>`);
        break;
      }
      case "edge":
        edges.push(item);
        break;
      default:
        throw new Error(`Unknown diagram item: ${item.type}`);
    }
  }

  for (const edge of edges) {
    const color = edgeColor[edge.kind];
    const dashed = edge.kind === "blocked" || edge.dashed;
    out.push(`<path d="${roundedPath(edge.points)}" fill="none" stroke="${color}" stroke-width="${edge.kind === "private" ? 2 : 2.5}"${dashed ? ' stroke-dasharray="5 5"' : ""} marker-end="url(#arrow-${edge.kind})"/>`);
    if (edge.kind === "blocked") {
      const [[x1, y1], [x2, y2]] = edge.points;
      const [cx, cy] = [(x1 + x2) / 2, (y1 + y2) / 2];
      out.push(`<circle cx="${cx}" cy="${cy}" r="9" fill="${c.bg}" stroke="${color}" stroke-width="1.75"/><line x1="${cx - 5.5}" y1="${cy - 5.5}" x2="${cx + 5.5}" y2="${cy + 5.5}" stroke="${color}" stroke-width="1.75"/>`);
    }
    if (edge.label) {
      out.push(`<text x="${edge.at[0]}" y="${edge.at[1]}" font-size="11.5" font-weight="600" fill="${color}"${edge.anchor ? ` text-anchor="${edge.anchor}"` : ""} stroke="${c.bg}" stroke-width="5" stroke-linejoin="round" paint-order="stroke">${esc(edge.label)}</text>`);
    }
  }
  if (bodyOffset) out.push("</g>");

  const legend = {
    allow: ["line", c.allow, spec.allowLegend ?? "allowed from allowlist"],
    private: ["line", c.private, spec.privateLegend ?? "private, in-VPC"],
    blocked: ["dash", c.danger, "blocked / no public access"],
    public: ["line", accent, "public ingress (WAF-filtered)"],
    inspect: ["box", c.wafStroke, "WAF / firewall inspection", c.wafFill],
    nodirect: ["box", c.danger, "no direct path to app", c.dangerFill]
  };
  const placed = [];
  let lx = 40, row = 0;
  for (const key of spec.legend) {
    const step = 40 + textWidth(legend[key][2], 12.5) + 44;
    if (lx > 40 && lx + step - 44 > spec.width - 40) { lx = 40; row++; }
    placed.push([key, lx, row]);
    lx += step;
  }
  for (const [key, lx, line] of placed) {
    const ly = height - 28 - (row - line) * 26;
    const [kind, color, label, fill] = legend[key];
    if (kind === "box") out.push(`<rect x="${lx + 8}" y="${ly - 7}" width="16" height="16" rx="4" fill="${fill}" stroke="${color}" stroke-width="1.5"/>`);
    else out.push(`<path d="M${lx},${ly + 1} L${lx + 28},${ly + 1}" stroke="${color}" stroke-width="2.5"${kind === "dash" ? ' stroke-dasharray="5 5"' : ""} marker-end="url(#arrow-${key === "blocked" ? "blocked" : key})"/>`);
    out.push(text(lx + 40, ly + 5, label, { size: 12.5, color: c.zoneText }));
  }

  const markers = Object.entries(edgeColor).map(([kind, color]) =>
    `<marker id="arrow-${kind}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="4.5" markerHeight="4.5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${color}"/></marker>`).join("");
  const defs = `<defs>${markers}<filter id="shadow" x="-10%" y="-10%" width="120%" height="140%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0f172a" flood-opacity="${c.shadow}"/></filter></defs>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${spec.width}" height="${height}" viewBox="0 0 ${spec.width} ${height}" font-family="${font}" role="img" aria-label="${esc(spec.ariaLabel ?? spec.title)}"><title>${esc(spec.title)}</title>${defs}${out.join("")}</svg>\n`;
}
