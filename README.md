# Perimeter

**🌐 Live site → <https://artofscripting.github.io/perimeter/>**

<p>
  <a href="./aws/README.md"><img src="./aws/logo.svg" alt="AWS" height="42"></a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="./azure/README.md"><img src="./azure/logo.svg" alt="Microsoft Azure" height="42"></a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="./gcp/README.md"><img src="./gcp/logo.svg" alt="Google Cloud" height="38"></a>
</p>

Reference guides for standing up a **locked-down cloud environment** on AWS,
Azure, or GCP, built on one consistent model:

- **One VPC/VNet hosts every asset.** No workload has a public/external IP.
- **No bastion or jump host.** All ingress is restricted to a single, centrally
  managed **allowlist of known IP/CIDR ranges**. The allowlist lives in exactly
  one object per cloud, and every ingress rule references it — change access for
  the whole environment by editing that one object.
- **All managed services are accessed locally to the VPC** over private
  endpoints with private DNS. Services disable public network access entirely, so
  nothing is reachable from the open internet.
- **The console and API are held to the same ranges.** Network rules do not
  cover the cloud's own control plane, so each guide also restricts sign-in and
  API calls to the known set.

## View it as a website

This repo doubles as a static site (`index.html`) you can host on **GitHub Pages**:

1. Push the repo to GitHub.
2. **Settings ▸ Pages ▸ Build and deployment** → Source **Deploy from a branch**,
   Branch **main** and folder **`/ (root)`** → **Save**.
3. Wait ~1 minute; the site is at `https://<user>.github.io/<repo>/`.

The site renders these same Markdown guides (so the `.md` files stay the single
source of truth) in a tabbed viewer with a per-page table of contents, copy
buttons, syntax-highlighted commands and the architecture diagrams. A toggle
switches between the **Private baseline** and **Public edge** architecture for
each cloud. Deep-link a guide with `#aws`, `#azure`, `#gcp` (baseline) or
`#aws/edge`, `#azure/edge`, `#gcp/edge` (public edge). Every section has its own
address too: use the `#` that appears beside a heading, for example
`#aws/edge/teardown`.

**Peering**, after the cloud buttons, connects the private networks of two
clouds. Pick any two of AWS, Azure and Google Cloud to see that pair's diagram
and step-by-step guide: [AWS + Azure](peering/aws-azure.md),
[AWS + Google Cloud](peering/aws-gcp.md) and
[Azure + Google Cloud](peering/azure-gcp.md). Native VPC/VNet peering does not
work between clouds, so each guide builds a route-based IPsec Site-to-Site VPN
with BGP, scoped routes and firewall rules, private DNS forwarding, logging,
verification and teardown. All baselines use `10.0.0.0/16`, so readdress one
side first. Deep-link a pair with `#peering/aws-gcp`.

**Search** (the button in the header, or press `/`) looks through all the
guides, including peering, and takes you to the matching section.

**Your values**, above the guide, takes your real ranges, regions, project and
hostname once and rewrites every command with them, marking each place it
changed. **System Name and Summary** lets you replace the headings in the cloud
diagrams; leave a field blank to keep that guide's default. This changes
diagrams only. Known networks are a list of **one or more** IPs or CIDRs: **Add
network** appends a row, the **×** beside a row removes it (at least one stays).
Each row can also take a **name** (such as "Branch office"). The name labels that
network in the diagrams and replaces the guides' example names ("HQ office",
"Corp VPN egress", "On-call admin") in the allowlist descriptions and comments.
The first three entries replace the guides' three example ranges; extra entries
are added to the lists and repeated lines that hold those ranges.
**Identity provider** picks your sign-in IdP (Microsoft Entra ID, Okta, Google,
Auth0, PingOne, OneLogin, Keycloak, JumpCloud or Amazon Cognito). The edge
guides' OIDC examples are written for Okta; choosing another swaps in its
issuer and endpoints and names it in the edge diagrams. Under **Diagrams:
private workloads** you can leave the secure Ubuntu VM out of the diagrams,
rename it, and name up to 12 private workloads; under **Diagrams: managed
services** you can replace the managed services card's entries with your own
(up to 12 each; the diagrams list five rows,
then a count). These only change the diagrams, which the site redraws in the
browser with `scripts/diagram-browser.js`. **Network range**, one per cloud,
moves that cloud's baseline off the shared `10.0.0.0/16` to another private
/16: every address in its commands, Terraform examples and diagrams follows,
which is what you need before connecting two clouds. All values are stored in your browser only and never leave it. Each guide's
checklist is tickable too, with its progress saved the same way. **Print / PDF**
lays the current guide out as a clean document, and the header has a light/dark
switch. **Download PNG** beneath each architecture diagram saves the currently
displayed light or dark version, including any applied values, at twice the
diagram's native resolution. The image is generated in your browser.

The page is locked down the way the guides ask you to lock down everything
else. The two third-party scripts it loads are version-pinned and checked
against an integrity hash, and a content security policy refuses inline script,
other origins and any outbound request.

> Opening `index.html` straight from disk shows a notice instead of the guides —
> browsers block the Markdown fetch over `file://`. Preview locally with
> `python -m http.server` (then open `http://localhost:8000`), or just rely on
> GitHub Pages, which serves over HTTP.

### Updating diagrams

The Mermaid blocks in this README, the six cloud guides and the three peering
guides are the diagram source.
GitHub renders them directly; the website uses generated light and dark SVGs
to retain its strict content security policy. Those SVGs are drawn from layout
specs in `scripts/diagrams.js` (rendered by `scripts/diagram-kit.js`), so when
you edit a Mermaid block, update the matching spec too, then run `npm ci` and
`npm run diagrams` and commit the updated SVGs with the Markdown. Each SVG
records a hash of its Mermaid source, so `npm test` fails until both are
regenerated together. Labels that show one of the site's "your values"
(allowlist ranges, hostname, region, project) are tagged with `data-field`;
the site swaps the reader's values into the SVG in the browser.
`npm run diagrams` also writes `scripts/diagram-icons.js` and
`scripts/diagram-logos.js` for browser-redrawn diagrams. Each provider's
baseline and public-edge diagrams embed its existing stylized `logo.svg`
artwork, so the badges also work offline and in both themes.
Icons are from
[Material Design Icons](https://pictogrammers.com/library/mdi/) (Apache-2.0)
and are embedded at build time; generation needs only Node.js.
The source cloud logos and the social card are separate artwork.
Run `npm test` to check source/image synchronization and browser rendering,
including label overflow, light/dark themes, mobile widths, print and
failed-image fallback. The tests need a Chrome-compatible browser: Puppeteer
normally downloads its own; to use an existing installation, set
`PUPPETEER_SKIP_DOWNLOAD=true` before `npm ci` and `PUPPETEER_EXECUTABLE_PATH`
to its executable before `npm test`.

### Plain pages for search engines and no-JavaScript readers

The interactive site renders the Markdown in the browser behind `#` addresses,
which a search engine cannot index as separate pages. So every guide also has a
plain HTML copy at its own address (`aws/`, `aws/public-edge.html`,
`peering/aws-azure.html` and so on), listed in `sitemap.xml` and at the foot of
the site. They are generated: after editing a guide, run `npm run pages` and
commit the result. `npm test` fails while a copy is out of date.

### One offline file

[`perimeter.html`](perimeter.html) holds every guide in a single
self-contained file: styles, diagrams, logos and the Terraform sources are
embedded, and it makes no requests. The site links to it as a download. It is
generated: after editing a guide, run `npm run single` and commit the result.
`npm test` fails while it is out of date.

### Logging

All three baseline Terraform modules now enable network and audit logging.
The guides include CLI/console setup, delivery verification, reader permissions,
retention and teardown: [AWS](aws/README.md#7a-enable-logging),
[Azure](azure/README.md#6a-enable-logging) and
[Google Cloud](gcp/README.md#6a-enable-logging). Public-edge guides add request,
WAF and firewall logging. Default operational retention is 30 days; built-in
audit retention and versioned archives have the documented exceptions.
Logging adds usage costs and requires account/subscription/project-wide
permissions for audit configuration. These are logs, not new alerts.

### A secure Ubuntu workload in each baseline

Each private baseline now builds a hardened **Ubuntu 24.04 LTS** VM with no
public IP (on by default; `create_ubuntu = false` leaves it out). cloud-init
locks down SSH and the kernel and turns on `ufw` with the same allowlist, and the
cloud's own agent ships `auth.log`, syslog, kernel, firewall and update logs to
the logging service over private paths only:
[AWS](aws/README.md#7b-a-secure-ubuntu-workload-that-ships-its-logs) (CloudWatch
agent, Session Manager access),
[Azure](azure/README.md#6b-a-secure-ubuntu-workload-that-ships-its-logs) (Azure
Monitor Agent through Private Link, Trusted Launch) and
[Google Cloud](gcp/README.md#6b-a-secure-ubuntu-workload-that-ships-its-logs) (Ops
Agent, Shielded VM, OS Login). With no internet egress, patch by rebuilding from
the latest image or through a private mirror.

## Guides

Each cloud has **two guides**: a fully-private **baseline**, and a **public edge**
that puts a web gateway + WAF + firewall in front so you can safely expose a
public app (optionally behind a login) while the app itself stays private.

| Cloud | Private baseline | Public edge (web gateway + WAF + firewall) |
| ----- | ---------------- | ------------------------------------------ |
| AWS   | [baseline](./aws/README.md) — VPC, managed prefix list allowlist, PrivateLink, private RDS | [public edge](./aws/public-edge.md) — CloudFront + AWS WAF → ALB → private ECS; Network Firewall |
| Azure | [baseline](./azure/README.md) — VNet, IP Group allowlist, Private Endpoints, Private DNS | [public edge](./azure/public-edge.md) — Front Door + WAF → App Gateway (WAF v2) → private App Service; Azure Firewall |
| GCP   | [baseline](./gcp/README.md) — VPC, firewall allowlist, Private Service Connect, VPC-SC | [public edge](./gcp/public-edge.md) — External LB + Cloud Armor + CDN → private Cloud Run; Cloud NGFW |

## The common pattern

```mermaid
flowchart TB
  known["Known networks: HQ, VPN, admins"] --> allow["One IP allowlist"]
  subgraph network["One VPC / VNet"]
    app["Private workloads<br/>No public or external IP"]
    endpoints["Private endpoints<br/>Private DNS"]
    app --> endpoints
  end
  allow -->|Trusted sources only| app
  endpoints --> services["Managed services<br/>Public access disabled"]
```

<details>
<summary>Text version of the diagram</summary>

```
   Known networks only            ┌──────────────────────────────────┐
   (HQ, VPN, admin CIDRs)         │   One VPC / VNet                   │
        │                         │                                    │
        │  allowlist = the only   │   [ Private workloads ]  no public │
        └────── trusted source ──▶│         │                          │
         (direct, or over VPN)    │         ▼                          │
                                   │   [ Private endpoints ] ──▶ managed│
                                   │     + private DNS           services│
                                   └──────────────────────────────────┘
                                     public internet: unreachable
```

</details>

Each baseline also ships as a **Terraform module** (`aws/terraform`,
`azure/terraform`, `gcp/terraform`) in which the allowlist is a single variable.
Each public edge has one too (`aws/terraform-edge`, `azure/terraform-edge`,
`gcp/terraform-edge`), applied after its baseline; the expensive parts
(network firewalls, internet egress) are off until you ask for them.

Each guide is self-contained: reference architecture, copy-pasteable CLI **and a
full click-by-click console/portal walkthrough** for when CLI isn't an option,
private DNS setup, policy guardrails that forbid public exposure, a verification
section you run from both an allowlisted and a non-allowlisted source, a
teardown, what it costs to run, and how to get back in if the allowlist locks
you out.

> Replace the placeholder ranges (`203.0.113.0/24`, `198.51.100.7/32`,
> `192.0.2.10/32`) with your real office/VPN/admin CIDRs before applying
> anything. You need **at least one** known network and can list as many as you
> like: add or delete entries in the one allowlist (or the Terraform
> `allowlist` variable) and every rule that uses it follows.

---

## License

The guides, commands and site code in this repository are released under the
[MIT License](LICENSE). Use them, adapt them and ship them. They are reference
material provided as-is: review every command against your own environment
before running it.

## Trademarks

AWS and the AWS logo are trademarks of Amazon.com, Inc. or its affiliates;
Microsoft Azure and the Azure logo are trademarks of the Microsoft group of
companies; Google Cloud and the Google Cloud logo are trademarks of Google LLC.
The badges in these documents are simplified, stylized representations used only
to identify the platforms each guide targets — they are **not** official assets
of Amazon, Microsoft or Google. Obtain official brand assets from each provider's
brand/trademark resources.
