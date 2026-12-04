import { join } from "node:path";
import { allowlistHeight, nodeHeight } from "./diagram-kit.js";

const knownNetworks = [["HQ", "203.0.113.0/24", "cidr1"], ["VPN", "198.51.100.7/32", "cidr2"], ["Admin", "192.0.2.10/32", "cidr3"]];

function baseline(d) {
  const sideX = d.side.inZone ? 660 : 680;
  const top = 204, data = 392, dataHeight = nodeHeight(3, true);
  return {
    accent: d.accent, width: 1000, height: 616, title: d.title, subtitle: d.subtitle,
    privateLegend: d.privateLegend, legend: ["allow", "private", "blocked"],
    items: [
      { type: "internet", x: 700, y: 22, w: 260, title: "Public Internet", sub: d.internet, to: [830, 112] },
      { type: "allowlist", x: 40, y: 160, w: 236, heading: "KNOWN NETWORKS", sub: "the one allowlist object", rows: knownNetworks, footer: [d.allowlist] },
      { type: "boundary", x: 316, y: 112, w: 644, h: 456, label: d.network, meta: d.meta },
      { type: "zone", x: 346, y: 164, w: d.side.inZone ? 584 : 310, h: 156, label: d.appZone },
      { type: "node", x: 366, y: top, w: 270, tone: "accent", ...d.app },
      { type: "node", x: sideX, y: top, w: 250, h: nodeHeight(2), ...d.side },
      { type: "zone", x: 346, y: 352, w: 584, h: 188, label: d.dataZone },
      { type: "node", x: 366, y: data, w: 266, h: dataHeight, tone: "accent", icon: "lan-connect", ...d.endpoints },
      { type: "node", x: 664, y: data, w: 246, h: dataHeight, icon: "cloud-lock", ...d.services },
      { type: "edge", kind: "allow", points: [[276, 246], [364, 246]], label: "allow only", at: [284, 236] },
      { type: "edge", kind: "private", points: [[500, top + nodeHeight(2)], [500, 350]], label: d.inside, at: [512, 324] },
      { type: "edge", kind: "private", points: [[632, data + 62], [662, data + 62]] }
    ]
  };
}

function edge(d) {
  const row = 518, rowHeight = nodeHeight(3, true);
  return {
    accent: d.accent, width: 1000, height: 712, title: d.title, subtitle: d.subtitle,
    privateLegend: d.privateLegend, legend: ["public", "inspect", "private", "nodirect"],
    items: [
      { type: "pill", tone: "users", x: 320, y: 92, w: 360, text: "Public users", host: ["https://", "app.example.com", "host"] },
      { type: "node", tone: "tint", x: 150, y: 152, w: 700, h: 70, ...d.cdn },
      { type: "pill", tone: "waf", x: 540, y: 167, w: 294, text: d.waf },
      { type: "boundary", x: 120, y: 252, w: 760, h: 178, label: d.edgeNetwork, meta: d.meta, metaFrom: 420 },
      { type: "node", tone: "accent", x: 150, y: 300, w: 340, h: 106, icon: "sitemap", ...d.gateway },
      { type: "node", x: 510, y: 300, w: 340, h: 106, icon: "wall-fire", ...d.firewall },
      { type: "boundary", tone: "neutral", x: 120, y: 470, w: 760, h: 196, label: d.privateNetwork, badge: d.badge },
      { type: "node", tone: "accent", x: 140, y: row, w: 260, h: rowHeight, icon: "application-cog", note: "admin: IP allowlist (baseline)", ...d.app },
      { type: "node", tone: "accent", x: 422, y: row, w: 210, h: rowHeight, icon: "lan-connect", ...d.endpoints },
      { type: "node", x: 654, y: row, w: 206, h: rowHeight, icon: "cloud-lock", titleSize: 14, ...d.services },
      { type: "edge", kind: "public", points: [[500, 132], [500, 150]] },
      { type: "edge", kind: "public", points: [[400, 222], [400, 298]], label: d.origin, at: [412, 244] },
      { type: "edge", kind: "public", points: [[375, 406], [375, 516]], label: d.peering, at: [387, 446] },
      { type: "edge", kind: "private", points: [[560, 470], [560, 408]], label: "inspected egress", at: [572, 446] },
      { type: "edge", kind: "private", points: [[400, row + 62], [420, row + 62]] },
      { type: "edge", kind: "private", points: [[632, row + 62], [652, row + 62]] }
    ]
  };
}

const shared = {
  accent: "shared", width: 1000, height: 500,
  title: "One model across AWS · Azure · GCP",
  subtitle: "Known-IP allowlist in → one VPC, all assets private → services reached over private endpoints",
  legend: ["allow", "private", "blocked"],
  items: [
    { type: "internet", x: 700, y: 22, w: 260, title: "Public Internet", sub: "unreachable from the network", to: [830, 112] },
    { type: "allowlist", x: 40, y: 150, w: 236, heading: "KNOWN NETWORKS", sub: "one allowlist object", rows: knownNetworks,
      footer: ["AWS: managed prefix list", "Azure: IP Group", "GCP: firewall source ranges"] },
    { type: "boundary", x: 320, y: 112, w: 640, h: 340, label: "VPC / VNet · 10.0.0.0/16" },
    { type: "node", tone: "accent", x: 350, y: 170, w: 290, icon: "server", title: "Private workloads",
      lines: ["no public / external IP", "mgmt + app ports ← allowlist only"] },
    { type: "node", x: 672, y: 170, w: 258, icon: "dns", title: "Private DNS",
      lines: ["service names resolve", "to private endpoint IPs"] },
    { type: "node", tone: "accent", x: 350, y: 320, w: 290, h: nodeHeight(3), icon: "lan-connect", title: "Private endpoints",
      lines: ["AWS PrivateLink", "Azure Private Link", "GCP Private Service Connect"] },
    { type: "node", x: 672, y: 320, w: 258, icon: "cloud-lock", title: "Managed services",
      lines: ["databases, storage, secrets", "public access disabled", "reached on private IPs"] },
    { type: "edge", kind: "allow", points: [[276, 212], [348, 212]], label: "allow only", at: [284, 202] },
    { type: "edge", kind: "private", points: [[640, 212], [670, 212]] },
    { type: "edge", kind: "private", points: [[495, 254], [495, 318]], label: "in-VPC only", at: [507, 291] },
    { type: "edge", kind: "private", points: [[640, 371], [670, 371]] }
  ]
};
if (150 + allowlistHeight(3, 3) > 452) throw new Error("Shared allowlist overflows");

export const diagrams = [
  ["README.md", "architecture", shared],
  [join("aws", "README.md"), join("aws", "architecture"), baseline({
    accent: "aws",
    meta: [["region", "us-east-1", "awsRegion"]],
    title: "AWS — Locked-down VPC, access by IP allowlist",
    subtitle: "No bastion · all assets private in one VPC · services reached over PrivateLink",
    internet: "no public IPs · no open ingress",
    allowlist: "= managed prefix list",
    network: "VPC · 10.0.0.0/16",
    appZone: "App subnet · 10.0.1.0/24",
    app: { icon: "server", title: "Workloads (EC2)", lines: ["no public IP", "SSH / RDP / 443 ← allowlist"] },
    side: { inZone: true, icon: "sitemap", title: "Internal LB (optional)", lines: ["allowlist source only", "no 0.0.0.0/0 rules"] },
    inside: "in-VPC only",
    dataZone: "Endpoint / data subnet · 10.0.2.0/24",
    endpoints: { title: "VPC endpoints", lines: ["ssm · secretsmanager · sts", "ecr · logs · kms", "Gateway: s3 · dynamodb"], tag: "PrivateLink · private DNS" },
    services: { title: "Managed services", lines: ["RDS (no public access)", "S3 / Secrets Manager", "resolve to 10.0.2.x"] }
  })],
  [join("aws", "public-edge.md"), join("aws", "public-edge"), edge({
    accent: "aws",
    meta: [["region", "us-east-1", "awsRegion"]],
    title: "AWS — Public edge in front of the private VPC",
    subtitle: "CloudFront + WAF → ALB web gateway → private app · Network Firewall inspects egress",
    cdn: { icon: "web-check", title: "Amazon CloudFront · CDN + TLS", lines: ["global edge, caching"] },
    waf: "AWS WAF · managed rules + rate limit",
    origin: "origin locked: CloudFront only",
    edgeNetwork: "Edge VPC · 10.1.0.0/16",
    gateway: { title: "Application Load Balancer", lines: ["internet-facing · public subnets", "10.1.0.0/24, 10.1.1.0/24"], tag: "+ optional OIDC / Cognito auth" },
    firewall: { title: "AWS Network Firewall", lines: ["stateful egress inspection", "domain allowlist", "NAT → internet (egress)"] },
    peering: "VPC peering",
    privateNetwork: "Private VPC · 10.0.0.0/16",
    badge: "no public IP · gateway-only",
    app: { title: "App · ECS Fargate", lines: ["no public IP", "SG accepts 443 from", "the ALB SG only"] },
    endpoints: { title: "Endpoints", lines: ["PrivateLink", "private DNS", "no NAT for AWS APIs"] },
    services: { title: "Managed services", lines: ["RDS (private)", "S3 / Secrets Manager", "private only"] }
  })],
  [join("azure", "README.md"), join("azure", "architecture"), baseline({
    accent: "azure",
    meta: [["location", "eastus", "azLocation"]],
    title: "Azure — Locked-down VNet, access by IP allowlist",
    subtitle: "No bastion · all assets private in one VNet · services reached over Private Link",
    internet: "public network access: Disabled",
    allowlist: "= Azure IP Group",
    network: "VNet · 10.0.0.0/16",
    appZone: "snet-app · 10.0.1.0/24",
    app: { icon: "server", title: "Virtual machines", lines: ["no public IP", "SSH / RDP / 443 ← allowlist (NSG)"] },
    side: { inZone: false, icon: "wall-fire", title: "Azure Firewall (optional)", lines: ["IP Group = source", "single choke point"] },
    inside: "in-VNet only",
    privateLegend: "private, in-VNet",
    dataZone: "snet-pe · 10.0.2.0/24",
    endpoints: { title: "Private endpoints", lines: ["Storage · SQL · Key Vault", "ACR · Cosmos DB", "Azure Private Link"], tag: "+ Private DNS zones" },
    services: { title: "Managed PaaS", lines: ["public access Disabled", "default action Deny", "resolve to 10.0.2.x"] }
  })],
  [join("azure", "public-edge.md"), join("azure", "public-edge"), edge({
    accent: "azure",
    meta: [["location", "eastus", "azLocation"]],
    title: "Azure — Public edge in front of the private VNet",
    subtitle: "Front Door + WAF → Application Gateway (WAF v2) → private app · Azure Firewall egress",
    cdn: { icon: "web-check", title: "Azure Front Door Premium", lines: ["CDN + TLS · global edge · private origin"] },
    waf: "WAF policy · DRS + bot + rate limit",
    origin: "public or Private Link origin",
    edgeNetwork: "Hub / edge VNet · 10.1.0.0/16",
    gateway: { title: "Application Gateway v2", lines: ["AppGatewaySubnet 10.1.0.0/24", "routing + TLS"], tag: "+ integrated WAF_v2 (regional)" },
    firewall: { title: "Azure Firewall Premium", lines: ["AzureFirewallSubnet 10.1.1.0/26", "FQDN egress rules + IDPS", "inspected egress"] },
    peering: "VNet peering",
    privateNetwork: "Private VNet · 10.0.0.0/16",
    privateLegend: "private, in-VNet",
    badge: "public access Disabled",
    app: { title: "App Service (private)", lines: ["VNet-integrated", "or Container Apps / AKS", "public access Disabled"] },
    endpoints: { title: "Endpoints", lines: ["Private Link", "Private DNS zones", "no public PaaS path"] },
    services: { title: "Managed PaaS", lines: ["Azure SQL (private)", "Storage / Key Vault", "private only"] }
  })],
  [join("gcp", "README.md"), join("gcp", "architecture"), baseline({
    accent: "gcp",
    meta: [["project", "perimeter-prod", "gcpProject"], ["region", "us-central1", "gcpRegion"]],
    title: "GCP — Locked-down VPC, access by IP allowlist",
    subtitle: "No bastion · no external IPs · Private Google Access + Private Service Connect",
    internet: "egress denied · no external IPs",
    allowlist: "= firewall source ranges",
    network: "VPC net-perimeter · 10.0.0.0/16",
    appZone: "snet-app · 10.0.1.0/24",
    app: { icon: "server", title: "Compute VMs", lines: ["no external IP", "22 / 3389 / 443 ← allowlist or IAP"] },
    side: { inZone: true, icon: "google", title: "Private Google Access", lines: ["on for the subnet", "default-deny egress"] },
    inside: "in-VPC only",
    dataZone: "Private service access · VPC Service Controls",
    endpoints: { title: "Private Service Connect", lines: ["all-apis endpoint 10.0.0.100", "restricted VIP 199.36.153.4/30", "Private Service Access"], tag: "+ Cloud DNS private zone" },
    services: { title: "Google services", lines: ["Storage / Secret Manager", "Cloud SQL (private IP)", "guarded by VPC-SC"] }
  })],
  [join("gcp", "public-edge.md"), join("gcp", "public-edge"), edge({
    accent: "gcp",
    meta: [["project", "perimeter-prod", "gcpProject"], ["region", "us-central1", "gcpRegion"]],
    title: "GCP — Public edge in front of the private backend",
    subtitle: "External Application LB + Cloud Armor + Cloud CDN → private Cloud Run · Cloud NGFW egress",
    cdn: { icon: "web-check", title: "Global external Application LB", lines: ["Cloud CDN + TLS · anycast · managed certs"] },
    waf: "Cloud Armor · OWASP + rate + DDoS",
    origin: "serverless NEG → backend",
    edgeNetwork: "Edge / host VPC · 10.1.0.0/16",
    gateway: { title: "Load balancer front end", lines: ["URL map + HTTPS proxy", "Cloud CDN caching"], tag: "+ optional Identity-Aware Proxy" },
    firewall: { title: "Cloud NGFW + Cloud IDS", lines: ["firewall policy, FQDN egress", "intrusion detection (mirror)", "Cloud NAT → internet (egress)"] },
    peering: "serverless NEG",
    privateNetwork: "Private VPC · 10.0.0.0/16",
    badge: "LB-only ingress · no public IP",
    app: { title: "Cloud Run service", lines: ["ingress: internal +", "cloud load balancing", "no public run.app access"] },
    endpoints: { title: "Private access", lines: ["Service Access peering", "private IP", "Cloud DNS"] },
    services: { title: "Google services", lines: ["Cloud SQL (private)", "Secret Manager", "VPC-SC guarded"] }
  })]
];
