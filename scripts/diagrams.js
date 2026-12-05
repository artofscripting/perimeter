import { allowlistHeight, nodeHeight } from "./diagram-kit.js";

const knownNetworks = [["HQ office", "203.0.113.0/24", "cidr1"], ["Corp VPN egress", "198.51.100.7/32", "cidr2"], ["On-call admin", "192.0.2.10/32", "cidr3"]];

// The private baseline of each cloud. The public-edge diagrams draw the same
// parts inside their private network, because the edge is built on top of it.
const clouds = {
  aws: {
    accent: "aws",
    meta: [["region", "us-east-1", "awsRegion"]],
    allowlist: "= managed prefix list",
    network: "VPC · 10.0.0.0/16",
    appZone: "App subnet · 10.0.1.0/24",
    dataZone: "Endpoint / data subnet · 10.0.2.0/24",
    inside: "in-VPC only",
    ubuntu: { title: "Secure Ubuntu 24.04", lines: ["no public IP · Session Manager", "ufw + hardened SSH / sysctl"], tag: "CloudWatch agent → logs" },
    logging: { icon: "text-box-search-outline", title: "CloudWatch Logs", lines: ["Ubuntu syslog + auth", "VPC flow logs", "CloudTrail → audit S3"] }
  },
  azure: {
    accent: "azure",
    meta: [["location", "eastus", "azLocation"]],
    privateLegend: "private, in-VNet",
    allowlist: "= Azure IP Group",
    network: "VNet · 10.0.0.0/16",
    appZone: "snet-app · 10.0.1.0/24",
    dataZone: "snet-pe · 10.0.2.0/24",
    inside: "in-VNet only",
    ubuntu: { title: "Secure Ubuntu 24.04", lines: ["no public IP · SSH key only", "ufw + hardened SSH / sysctl"], tag: "Azure Monitor Agent → logs" },
    logging: { icon: "text-box-search-outline", title: "Log Analytics", lines: ["Ubuntu syslog (AMA)", "activity + flow logs", "over Private Link (AMPLS)"] }
  },
  gcp: {
    accent: "gcp",
    meta: [["project", "perimeter-prod", "gcpProject"], ["region", "us-central1", "gcpRegion"]],
    allowlist: "= firewall source ranges",
    network: "VPC net-perimeter · 10.0.0.0/16",
    appZone: "snet-app · 10.0.1.0/24",
    dataZone: "Private service access · VPC Service Controls",
    inside: "in-VPC only",
    ubuntu: { title: "Secure Ubuntu 24.04", lines: ["no external IP · OS Login", "ufw + hardened SSH / sysctl"], tag: "Ops Agent → Cloud Logging" },
    logging: { icon: "text-box-search-outline", title: "Cloud Logging", lines: ["bucket perimeter-logs", "Ubuntu (Ops Agent)", "flow, firewall + audit"] }
  }
};

// Reader options (the site's "Your values"), all optional:
//   ubuntu: false      leave the Ubuntu VM out
//   ubuntuName         a name for it (the OS moves to a detail line)
//   workloads          names of the private workloads; the first few are drawn
//   services           names of the managed services reached over private endpoints
//   idp                the identity provider the public edge signs users in with
//   networks           how many known networks the reader has (1 or 2); the
//                      allowlist card drops the rows it doesn't need
// With none set, the drawings are the generated ones.
const SHOWN = 5;
const networkRows = (o) => o.networks >= 1 && o.networks < knownNetworks.length ? knownNetworks.slice(0, o.networks) : knownNetworks;
const listed = (names) => names.length > SHOWN ? [...names.slice(0, SHOWN - 1), `+${names.length - SHOWN + 1} more`] : names;
const ubuntuCard = (p, o) => o.ubuntuName
  ? { ...p.ubuntu, title: o.ubuntuName, lines: [p.ubuntu.lines[0], "Ubuntu 24.04 · ufw · hardened"], fit: "title" }
  : p.ubuntu;
const loggingCard = (p, o) => o.ubuntu === false
  ? { ...p.logging, lines: p.logging.lines.filter((line) => !line.includes("Ubuntu")) }
  : p.logging;
const footerOf = (node) => node.tag || node.note;
const servicesCard = (d, o) => o.services?.length
  ? { ...d.services, lines: listed(o.services), note: "private endpoints only", fit: "lines" }
  : d.services;

function baseline(p, d, o) {
  const ubuntu = o.ubuntu !== false, gap = 16, zoneY = 164;
  const app = o.workloads?.length ? { ...d.app, lines: listed(o.workloads), note: "no public IP · allowlist only", fit: "lines" } : d.app;
  const appHeight = nodeHeight(app.lines.length, footerOf(app)), ubuntuHeight = nodeHeight(2, true);
  const stack = appHeight + (ubuntu ? gap + ubuntuHeight : 0);
  // At least tall enough that the logging card stays clear of the allowlist.
  const zoneHeight = Math.max(stack + 60, 214);
  let shift = zoneHeight - 266;
  const row1 = zoneY + 40 + (zoneHeight - 60 - stack) / 2, row2 = row1 + appHeight + gap;
  const dataZone = 462 + shift, data = 502 + shift, dataHeight = nodeHeight(3, true);
  const services = servicesCard(d, o);
  const servicesHeight = Math.max(dataHeight, nodeHeight(services.lines.length, footerOf(services)));
  shift += servicesHeight - dataHeight;
  const logging = loggingCard(p, o);
  const sideY = row1 + (stack - nodeHeight(2)) / 2;
  return {
    accent: p.accent, width: 1000, height: 726 + shift, title: d.title, subtitle: d.subtitle,
    providerLogo: p.accent, bodyOffset: 76,
    privateLegend: p.privateLegend, legend: ["allow", "private", "blocked"],
    items: [
      { type: "internet", x: 700, y: 22, w: 260, title: "Public Internet", sub: d.internet, to: [830, 112] },
      { type: "allowlist", x: 40, y: 180, w: 236, heading: "KNOWN NETWORKS", sub: "the one allowlist object", rows: networkRows(o), footer: [p.allowlist] },
      { type: "node", x: 40, y: data + 11, w: 236, h: nodeHeight(logging.lines.length), ...logging },
      { type: "boundary", x: 316, y: 112, w: 644, h: 566 + shift, label: p.network, meta: p.meta },
      { type: "zone", x: 346, y: zoneY, w: d.side.inZone ? 584 : 310, h: zoneHeight, label: p.appZone },
      { type: "node", x: 366, y: row1, w: 270, tone: "accent", ...app },
      ...ubuntu ? [{ type: "node", x: 366, y: row2, w: 270, h: ubuntuHeight, tone: "accent", icon: "ubuntu", ...ubuntuCard(p, o) }] : [],
      { type: "node", x: d.side.inZone ? 660 : 680, y: sideY, w: 250, h: nodeHeight(2), ...d.side },
      { type: "zone", x: 346, y: dataZone, w: 584, h: 188 + servicesHeight - dataHeight, label: p.dataZone },
      { type: "node", x: 366, y: data, w: 266, h: dataHeight, tone: "accent", icon: "lan-connect", ...d.endpoints },
      { type: "node", x: 664, y: data, w: 246, h: servicesHeight, icon: "cloud-lock", ...services },
      { type: "edge", kind: "allow", points: [[276, row1 + 42], [364, row1 + 42]], label: "allow only", at: [284, row1 + 32] },
      // From the allowlist card, or, when fewer networks leave it short, branching off the arrow above.
      ...ubuntu ? [{ type: "edge", kind: "allow", points: 180 + allowlistHeight(networkRows(o).length, 1) > row2 + 53
        ? [[276, row2 + 53], [364, row2 + 53]]
        : [[320, row1 + 42], [320, row2 + 53], [364, row2 + 53]] }] : [],
      { type: "edge", kind: "private", points: [[500, row1 + stack], [500, dataZone - 2]], label: p.inside, at: [512, dataZone - 18] },
      { type: "edge", kind: "private", points: [[632, data + 62], [662, data + 62]] },
      { type: "edge", kind: "private", points: [[364, data + 62], [278, data + 62]], label: "logs", at: [283, data + 52] }
    ]
  };
}

function edge(p, d, o) {
  const top = 470, row1 = 558, row1Height = nodeHeight(3, true), gap = 16;
  let app = { note: "admin: IP allowlist (baseline)", ...d.app }, gateway = d.gateway;
  if (o.idp) {
    const label = d.signIn[1].replace("%s", o.idp);
    if (d.signIn[0] === "gateway") gateway = { ...gateway, tag: label, fit: "footer" };
    else app = { ...app, lines: [...app.lines, label], fit: "lines" };
  }
  const appHeight = nodeHeight(app.lines.length, true);
  // The right-hand column: the reader's workloads, then the Ubuntu VM.
  const right = [];
  if (o.workloads?.length) right.push({ icon: "server", title: "Private workloads", lines: listed(o.workloads), note: "admin: IP allowlist (baseline)", fit: "lines" });
  if (o.ubuntu !== false) right.push({ icon: "ubuntu", ...ubuntuCard(p, o) });
  let y = row1, ubuntuBottom;
  const column = right.map((node) => {
    const h = right.length === 1 ? Math.max(row1Height, nodeHeight(node.lines.length, footerOf(node))) : nodeHeight(node.lines.length, footerOf(node));
    const item = { type: "node", tone: "accent", x: 652, y, w: 276, h, ...node };
    if (node.icon === "ubuntu") ubuntuBottom = y + h;
    y += h + gap;
    return item;
  });
  const shift = Math.max(row1 + appHeight, y - gap) + 20 - 702;
  const row2 = 774 + shift, row2Height = nodeHeight(3);
  const services = servicesCard(d, o);
  const extra = Math.max(row2Height, nodeHeight(services.lines.length, footerOf(services))) - row2Height;
  return {
    accent: p.accent, width: 1000, height: 1012 + shift + extra, title: d.title, subtitle: d.subtitle,
    providerLogo: p.accent,
    privateLegend: p.privateLegend, allowLegend: "admin access from allowlist",
    legend: ["public", "inspect", "private", "nodirect", "allow"],
    items: [
      { type: "pill", tone: "users", x: 320, y: 92, w: 360, text: "Public users", host: ["https://", "app.example.com", "host"] },
      { type: "node", tone: "tint", x: 150, y: 152, w: 700, h: 70, ...d.cdn },
      { type: "pill", tone: "waf", x: 540, y: 167, w: 294, text: d.waf },
      { type: "boundary", x: 120, y: 252, w: 760, h: 178, label: d.edgeNetwork, meta: p.meta, metaFrom: 420 },
      { type: "node", tone: "accent", x: 150, y: 300, w: 340, h: 106, icon: "sitemap", ...gateway },
      { type: "node", x: 510, y: 300, w: 340, h: 106, icon: "wall-fire", ...d.firewall },
      { type: "boundary", tone: "neutral", x: 320, y: top, w: 640, h: 450 + shift + extra, label: d.privateNetwork, badge: d.badge },
      { type: "zone", x: 336, y: 518, w: 608, h: 184 + shift, label: p.appZone },
      { type: "node", tone: "accent", x: 352, y: row1, w: 280, h: Math.max(row1Height, appHeight), icon: "application-cog", ...app },
      ...column,
      { type: "zone", x: 336, y: 734 + shift, w: 608, h: 162 + extra, label: p.dataZone },
      { type: "node", tone: "accent", x: 352, y: row2, w: 280, h: row2Height, icon: "lan-connect", ...d.endpoints },
      { type: "node", x: 652, y: row2, w: 276, h: row2Height + extra, icon: "cloud-lock", ...services },
      { type: "allowlist", x: 40, y: 500, w: 236, heading: "KNOWN NETWORKS", sub: "the baseline allowlist", rows: networkRows(o), footer: [p.allowlist] },
      { type: "node", x: 40, y: row2, w: 236, h: nodeHeight(loggingCard(p, o).lines.length), ...loggingCard(p, o) },
      { type: "edge", kind: "public", points: [[500, 132], [500, 150]] },
      { type: "edge", kind: "public", points: [[400, 222], [400, 298]], label: d.origin, at: [412, 244] },
      // Bends right of the private network's tab instead of crossing it.
      { type: "edge", kind: "public", points: [[420, 406], [420, 450], [580, 450], [580, row1 - 2]], label: d.peering, at: [594, 444] },
      // Not on AWS: a peering connection does not carry internet-bound traffic.
      ...d.egress === false ? [] : [{ type: "edge", kind: "private", points: [[720, top], [720, 408]], label: "inspected egress", at: [732, 446] }],
      { type: "edge", kind: "private", points: [[492, row1 + Math.max(row1Height, appHeight)], [492, 732 + shift]], label: p.inside, at: [504, 722 + shift] },
      ...ubuntuBottom ? [{ type: "edge", kind: "private", points: [[790, ubuntuBottom], [790, 732 + shift]], label: "agent logs", at: [802, 712 + shift] }] : [],
      { type: "edge", kind: "private", points: [[632, row2 + 51], [650, row2 + 51]] },
      { type: "edge", kind: "allow", points: [[276, row1 + 62], [350, row1 + 62]], label: "admin only", at: [282, row1 + 52] },
      { type: "edge", kind: "private", points: [[350, row2 + 51], [278, row2 + 51]], label: "logs", at: [292, row2 + 41] }
    ]
  };
}
// The overview. Named workloads and services make their cards taller, and the
// rest of the drawing moves down to suit.
function shared(o) {
  const app = o.workloads?.length
    ? { title: "Private workloads", lines: listed(o.workloads), note: "no public IP · allowlist only", fit: "lines" }
    : { title: "Private workloads", lines: ["no public / external IP", "mgmt + app ports ← allowlist only"] };
  const services = o.services?.length
    ? { title: "Managed services", lines: listed(o.services), note: "private endpoints only", fit: "lines" }
    : { title: "Managed services", lines: ["databases, storage, secrets", "public access disabled", "reached on private IPs"] };
  const appHeight = Math.max(nodeHeight(2), nodeHeight(app.lines.length, footerOf(app)));
  const row2 = 170 + appHeight + 66, endpointsHeight = nodeHeight(3);
  const servicesHeight = Math.max(endpointsHeight, nodeHeight(services.lines.length, footerOf(services)));
  const bottom = row2 + servicesHeight + 30, shift = bottom - 452;
  const rows = networkRows(o);
  if (150 + allowlistHeight(rows.length, 3) > bottom) throw new Error("Shared allowlist overflows");
  return {
    accent: "shared", width: 1000, height: 500 + shift,
    // the reader's own title and summary run the full width, so the body moves below them
    ...(o.systemName || o.summary ? { bodyOffset: 76, measureHeadings: true } : {}),
    title: "One model across AWS · Azure · GCP",
    subtitle: "Known-IP allowlist in → one VPC, all assets private → services reached over private endpoints",
    legend: ["allow", "private", "blocked"],
    items: [
      { type: "internet", x: 700, y: 22, w: 260, title: "Public Internet", sub: "unreachable from the network", to: [830, 112] },
      { type: "allowlist", x: 40, y: 150, w: 236, heading: "KNOWN NETWORKS", sub: "one allowlist object", rows,
        footer: ["AWS: managed prefix list", "Azure: IP Group", "GCP: firewall source ranges"] },
      { type: "boundary", x: 320, y: 112, w: 640, h: 340 + shift, label: "VPC / VNet · 10.0.0.0/16" },
      { type: "node", tone: "accent", x: 350, y: 170, w: 290, h: appHeight, icon: "server", ...app },
      { type: "node", x: 672, y: 170, w: 258, icon: "dns", title: "Private DNS",
        lines: ["service names resolve", "to private endpoint IPs"] },
      { type: "node", tone: "accent", x: 350, y: row2, w: 290, h: endpointsHeight, icon: "lan-connect", title: "Private endpoints",
        lines: ["AWS PrivateLink", "Azure Private Link", "GCP Private Service Connect"] },
      { type: "node", x: 672, y: row2, w: 258, h: servicesHeight, icon: "cloud-lock", ...services },
      { type: "edge", kind: "allow", points: [[276, 212], [348, 212]], label: "allow only", at: [284, 202] },
      { type: "edge", kind: "private", points: [[640, 212], [670, 212]] },
      { type: "edge", kind: "private", points: [[495, 170 + appHeight], [495, row2 - 2]], label: "in-VPC only", at: [507, row2 - 29] },
      { type: "edge", kind: "private", points: [[640, row2 + 51], [670, row2 + 51]] }
    ]
  };
}

const peerClouds = {
  aws: { label: "AWS", network: "AWS VPC", cidr: "10.0.0.0/16", subnet: "10.0.1.0/24",
    gateway: "Virtual private gateway", asn: "64512", endpoints: "2 VPN connections · 4 outside IPs",
    region: ["us-east-1", "awsRegion"], logs: "CloudWatch Logs", logLines: ["VPN tunnel logs", "VPC flow logs + CloudTrail", "Ubuntu logs stay in AWS"] },
  azure: { label: "Azure", network: "Azure VNet", cidr: "10.20.0.0/16", subnet: "10.20.1.0/24",
    gateway: "Active-active VPN Gateway", asn: "65515", endpoints: "2 Standard public IPs",
    region: ["eastus", "azLocation"], logs: "Log Analytics", logLines: ["Gateway + tunnel diagnostics", "VNet flow logs + activity", "Ubuntu logs stay in Azure"] },
  gcp: { label: "Google Cloud", network: "Google Cloud VPC", cidr: "10.40.0.0/16", subnet: "10.40.1.0/24",
    gateway: "HA VPN + Cloud Router", asn: "64514", endpoints: "2 HA VPN public IPs",
    region: ["us-central1", "gcpRegion"], logs: "Cloud Logging", logLines: ["VPN + firewall logs", "VPC flow logs + audit", "Ubuntu logs stay in Google Cloud"] }
};

function peering(left, right) {
  const a = peerClouds[left], b = peerClouds[right], tunnels = left === "aws" ? 4 : 2;
  return {
    accent: "shared", width: 1200, height: 790, measureHeadings: true,
    title: `${a.label} + ${b.label} · Encrypted network connection`, titleMax: 1120,
    subtitle: "Cross-cloud Site-to-Site VPN · public internet underlay · private workloads · not native peering", subtitleMax: 1120,
    allowLegend: "scoped workload access", privateLegend: "IPsec: encrypted internet transport",
    legend: ["allow", "private", "nodirect"],
    items: [
      { type: "provider-logo", provider: left, x: 40, y: 110 },
      { type: "provider-logo", provider: right, x: 1000, y: 110 },
      { type: "node", x: 320, y: 110, w: 560, icon: "shield-check",
        title: `${tunnels} configured IPsec tunnels · BGP on every tunnel`,
        lines: ["Redundant gateway paths; no public workload IPs"] },
      ...[[a, 40], [b, 700]].flatMap(([p, x]) => [
        { type: "boundary", x, y: 206, w: 460, h: 514, label: `${p.network} · ${p.cidr}`, tone: "neutral" },
        { type: "node", x: x + 24, y: 270, w: 412, icon: "lan-connect", tone: "accent",
          title: p.gateway, lines: [`BGP ASN ${p.asn}`, p.endpoints, [["region "], p.region]] },
        { type: "node", x: x + 24, y: 450, w: 412, icon: "server", title: "Private workloads",
          lines: [`${p.subnet} · private IPs only`, "Remote app CIDR + required ports only", "Return path through the VPN gateway"] },
        { type: "node", x: x + 24, y: 586, w: 412, icon: "text-box-search-outline", title: p.logs, lines: p.logLines },
        { type: "edge", kind: "allow", points: [[x + 210, 450], [x + 210, 374]] },
        { type: "edge", kind: "allow", points: [[x + 250, 374], [x + 250, 448]] },
        { type: "edge", kind: "private", points: [[x + 230, 552], [x + 230, 584]] }
      ]),
      { type: "node", x: 510, y: 270, w: 180, icon: "shield-check", title: "IPsec VPN",
        lines: ["IKEv2 encryption", `${tunnels} tunnels`, "BGP per tunnel"] },
      { type: "node", x: 510, y: 450, w: 180, icon: "lan-connect", title: "Routing",
        lines: ["Local ranges only", "No default route", "No transit mesh"] },
      { type: "node", x: 510, y: 586, w: 180, icon: "server-network", title: "Private DNS",
        lines: ["Private resolvers", "Suffix forwarding", "Scoped port 53"] },
      { type: "edge", kind: "private", points: [[476, 308], [508, 308]] },
      { type: "edge", kind: "private", points: [[508, 344], [478, 344]] },
      { type: "edge", kind: "private", points: [[692, 308], [722, 308]] },
      { type: "edge", kind: "private", points: [[724, 344], [692, 344]] }
    ]
  };
}

export const buildDiagrams = (o = {}) => [
  ["README.md", "architecture", shared(o)],
  ["aws/README.md", "aws/architecture", baseline(clouds.aws, {
    title: "AWS — Locked-down VPC, access by IP allowlist",
    subtitle: "No bastion · all assets private in one VPC · services reached over PrivateLink · logs stay private",
    internet: "no public IPs · no open ingress",
    app: { icon: "server", title: "Workloads (EC2)", lines: ["no public IP", "SSH / RDP / 443 ← allowlist"] },
    side: { inZone: true, icon: "sitemap", title: "Internal LB (optional)", lines: ["allowlist source only", "no 0.0.0.0/0 rules"] },
    endpoints: { title: "VPC endpoints", lines: ["ssm · secretsmanager · sts", "ecr · logs · kms", "Gateway: s3 · dynamodb"], tag: "PrivateLink · private DNS" },
    services: { title: "Managed services", lines: ["RDS (no public access)", "S3 / Secrets Manager", "resolve to 10.0.2.x"] }
  }, o)],
  ["aws/public-edge.md", "aws/public-edge", edge(clouds.aws, {
    signIn: ["gateway", "+ OIDC sign-in · %s"],
    title: "AWS — Public edge in front of the private VPC",
    subtitle: "CloudFront + WAF → ALB web gateway → private app in the baseline VPC · Network Firewall inspects the edge",
    egress: false,
    cdn: { icon: "web-check", title: "Amazon CloudFront · CDN + TLS", lines: ["global edge, caching"] },
    waf: "AWS WAF · managed rules + rate limit",
    origin: "origin locked: CloudFront only",
    edgeNetwork: "Edge VPC · 10.1.0.0/16",
    gateway: { title: "Application Load Balancer", lines: ["internet-facing · public subnets", "10.1.0.0/24, 10.1.1.0/24"], tag: "+ optional OIDC / Cognito auth" },
    firewall: { title: "AWS Network Firewall", lines: ["inspects edge VPC traffic", "domain allowlist", "app egress: Transit Gateway"] },
    peering: "VPC peering",
    privateNetwork: "Private VPC · 10.0.0.0/16",
    badge: "no public IP · gateway-only",
    app: { title: "App · ECS Fargate", lines: ["no public IP", "SG accepts 443 from", "the ALB SG only"] },
    endpoints: { title: "VPC endpoints", lines: ["PrivateLink + private DNS", "ssm · logs · secretsmanager", "no NAT for AWS APIs"] },
    services: { title: "Managed services", lines: ["RDS (private)", "S3 / Secrets Manager", "private only"] }
  }, o)],
  ["azure/README.md", "azure/architecture", baseline(clouds.azure, {
    title: "Azure — Locked-down VNet, access by IP allowlist",
    subtitle: "No bastion · all assets private in one VNet · services reached over Private Link · logs stay private",
    internet: "public network access: Disabled",
    app: { icon: "server", title: "Virtual machines", lines: ["no public IP", "SSH / RDP / 443 ← allowlist (NSG)"] },
    side: { inZone: false, icon: "wall-fire", title: "Azure Firewall (optional)", lines: ["IP Group = source", "single choke point"] },
    endpoints: { title: "Private endpoints", lines: ["Storage · SQL · Key Vault", "ACR · Cosmos DB · Monitor", "Azure Private Link"], tag: "+ Private DNS zones" },
    services: { title: "Managed PaaS", lines: ["public access Disabled", "default action Deny", "resolve to 10.0.2.x"] }
  }, o)],
  ["azure/public-edge.md", "azure/public-edge", edge(clouds.azure, {
    signIn: ["app", "Easy Auth sign-in · %s"],
    title: "Azure — Public edge in front of the private VNet",
    subtitle: "Front Door + WAF → Application Gateway (WAF v2) → private app in the baseline VNet · Azure Firewall egress",
    cdn: { icon: "web-check", title: "Azure Front Door Premium", lines: ["CDN + TLS · global edge · private origin"] },
    waf: "WAF policy · DRS + bot + rate limit",
    origin: "public or Private Link origin",
    edgeNetwork: "Hub / edge VNet · 10.1.0.0/16",
    gateway: { title: "Application Gateway v2", lines: ["AppGatewaySubnet 10.1.0.0/24", "routing + TLS"], tag: "+ integrated WAF_v2 (regional)" },
    firewall: { title: "Azure Firewall Premium", lines: ["AzureFirewallSubnet 10.1.1.0/26", "FQDN egress rules + IDPS", "inspected egress"] },
    peering: "VNet peering",
    privateNetwork: "Private VNet · 10.0.0.0/16",
    badge: "public access Disabled",
    app: { title: "App Service (private)", lines: ["VNet-integrated", "or Container Apps / AKS", "public access Disabled"] },
    endpoints: { title: "Private endpoints", lines: ["Private Link + DNS zones", "SQL · Storage · Key Vault", "Azure Monitor (AMPLS)"] },
    services: { title: "Managed PaaS", lines: ["Azure SQL (private)", "Storage / Key Vault", "public access Disabled"] }
  }, o)],
  ["gcp/README.md", "gcp/architecture", baseline(clouds.gcp, {
    title: "GCP — Locked-down VPC, access by IP allowlist",
    subtitle: "No bastion · no external IPs · Private Google Access + Private Service Connect · logs stay private",
    internet: "egress denied · no external IPs",
    app: { icon: "server", title: "Compute VMs", lines: ["no external IP", "22 / 3389 / 443 ← allowlist or IAP"] },
    side: { inZone: true, icon: "google", title: "Private Google Access", lines: ["on for the subnet", "default-deny egress"] },
    endpoints: { title: "Private Service Connect", lines: ["all-apis endpoint 10.0.0.100", "restricted VIP 199.36.153.4/30", "Private Service Access"], tag: "+ Cloud DNS private zone" },
    services: { title: "Google services", lines: ["Storage / Secret Manager", "Cloud SQL (private IP)", "guarded by VPC-SC"] }
  }, o)],
  ["gcp/public-edge.md", "gcp/public-edge", edge(clouds.gcp, {
    signIn: ["gateway", "+ IAP sign-in · %s"],
    title: "GCP — Public edge in front of the private backend",
    subtitle: "External Application LB + Cloud Armor + Cloud CDN → private Cloud Run in the baseline VPC · Cloud NGFW egress",
    cdn: { icon: "web-check", title: "Global external Application LB", lines: ["Cloud CDN + TLS · anycast · managed certs"] },
    waf: "Cloud Armor · OWASP + rate + DDoS",
    origin: "serverless NEG → backend",
    edgeNetwork: "Edge / host VPC · 10.1.0.0/16",
    gateway: { title: "Load balancer front end", lines: ["URL map + HTTPS proxy", "Cloud CDN caching"], tag: "+ optional Identity-Aware Proxy" },
    firewall: { title: "Cloud NGFW + Cloud IDS", lines: ["firewall policy, FQDN egress", "intrusion detection (mirror)", "Cloud NAT → internet (egress)"] },
    peering: "serverless NEG",
    privateNetwork: "Private VPC · 10.0.0.0/16",
    badge: "LB-only ingress · no public IP",
    app: { title: "Cloud Run service", lines: ["internal + LB ingress only", "Direct VPC egress → snet-app", "no public run.app access"] },
    endpoints: { title: "Private access", lines: ["Private Service Connect", "Service Access peering", "Cloud DNS private zone"] },
    services: { title: "Google services", lines: ["Cloud SQL (private)", "Secret Manager", "VPC-SC guarded"] }
  }, o)],
  ...[["aws", "azure"], ["aws", "gcp"], ["azure", "gcp"]].map(([left, right]) =>
    [`peering/${left}-${right}.md`, `peering/${left}-${right}`, peering(left, right)])
].map(([file, target, spec]) => {
  const title = o.systemName || spec.title, subtitle = o.summary || spec.subtitle;
  return [file, target, {
    ...spec,
    ...(o.systemName ? { title: o.systemName, titleMax: 920 } : {}),
    ...(o.summary ? { subtitle: o.summary, subtitleMax: 920 } : {}),
    ...(o.systemName || o.summary ? { ariaLabel: [title, subtitle].filter(Boolean).join(". ") } : {})
  }];
});

export const diagrams = buildDiagrams();
