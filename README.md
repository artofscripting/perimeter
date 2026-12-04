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

**Search** (the button in the header, or press `/`) looks through all six
guides at once and takes you to the matching section.

**Your values**, above the guide, takes your real ranges, regions, project and
hostname once and rewrites every command with them, marking each place it
changed. They are stored in your browser only and never leave it. Each guide's
checklist is tickable too, with its progress saved the same way. **Print / PDF**
lays the current guide out as a clean document, and the header has a light/dark
switch.

The page is locked down the way the guides ask you to lock down everything
else. The two third-party scripts it loads are version-pinned and checked
against an integrity hash, and a content security policy refuses inline script,
other origins and any outbound request.

> Opening `index.html` straight from disk shows a notice instead of the guides —
> browsers block the Markdown fetch over `file://`. Preview locally with
> `python -m http.server` (then open `http://localhost:8000`), or just rely on
> GitHub Pages, which serves over HTTP.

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

![The shared model: an IP allowlist feeding one VPC of private assets reached over private endpoints](architecture.svg)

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

Each guide is self-contained: reference architecture, copy-pasteable CLI **and a
full click-by-click console/portal walkthrough** for when CLI isn't an option,
private DNS setup, policy guardrails that forbid public exposure, a verification
section you run from both an allowlisted and a non-allowlisted source, a
teardown, what it costs to run, and how to get back in if the allowlist locks
you out.

> Replace the placeholder ranges (`203.0.113.0/24`, `198.51.100.7/32`,
> `192.0.2.10/32`) with your real office/VPN/admin CIDRs before applying
> anything.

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
