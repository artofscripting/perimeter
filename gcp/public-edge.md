<img src="logo.svg" alt="Google Cloud" height="48">

# GCP — Public Edge (Web Gateway + WAF + Firewall)

This guide **extends the [Private baseline](README.md)**. The baseline keeps every
asset private and admits only a known IP allowlist. To serve the *public*
internet — optionally behind a login — this puts a managed edge in front of the
private backend:

- A **web gateway** — the **global external Application Load Balancer** — is the
  single public entry point (anycast IP, global, with Google's edge + **Cloud
  CDN**).
- A **WAF** — **Cloud Armor** — attaches to the load balancer's backend with
  preconfigured OWASP rules, rate limiting, bot management, and adaptive DDoS
  protection.
- A **firewall** — **Cloud NGFW** firewall policies (+ optional **Cloud IDS**) in
  the edge/host VPC — controls and inspects egress.
- The **backend stays private**: a **Cloud Run** service (or MIG/GKE) with ingress
  restricted to the load balancer, connecting to Cloud SQL over private IP.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (Google Cloud console)](#doing-it-by-hand-google-cloud-console).

---

## Reference architecture

```mermaid
flowchart TB
  users["Public users"] -->|HTTPS| lb["Global external Application Load Balancer<br/>Cloud CDN, TLS and Cloud Armor WAF"]
  subgraph edgevpc["Edge / host VPC: 10.1.0.0/16"]
    firewall["Cloud NGFW<br/>Optional Cloud IDS"]
    nat["Cloud NAT"]
    firewall --> nat
  end
  subgraph vpc["Private baseline VPC: 10.0.0.0/16"]
    subgraph appnet["snet-app: 10.0.1.0/24"]
      app["Cloud Run<br/>Internal and load-balancer ingress<br/>Direct VPC egress; optional Identity-Aware Proxy"]
      ubuntu["Secure Ubuntu 24.04<br/>OS Login; Ops Agent"]
    end
    subgraph private["Private service access and VPC Service Controls"]
      psa["Private Service Connect<br/>Private Service Access"]
      sql["Cloud SQL, Secret Manager<br/>Private only"]
    end
    app --> psa
    ubuntu -->|Agent logs| psa
    psa --> sql
  end
  lb -->|Serverless NEG| app
  app -->|VPC egress| firewall
  nat --> internet["Internet"]
  known["Known networks: HQ, VPN, admins"] --> admin["Firewall source ranges<br/>Baseline allowlist"]
  admin -->|Admin access| app
  psa -->|Logs| logs["Cloud Logging<br/>Bucket perimeter-logs: Ubuntu, flow, firewall, audit"]
```

<details>
<summary>Text version of the diagram</summary>

```
  Public users
      │  HTTPS (anycast)
      ▼
 ┌───────────────────────────────────────────────┐
 │ Global External Application Load Balancer       │  ◀── Cloud Armor (OWASP CRS,
 │ + Cloud CDN + Google-managed TLS               │       rate limit, bot, adaptive DDoS)
 └───────────────────────┬────────────────────────┘
                         │  Serverless NEG (or hybrid/zonal NEG)
                         ▼
 ┌──────────────── Edge / Host VPC  10.1.0.0/16 ──────────────┐
 │  Cloud NGFW firewall policies  ·  Cloud IDS (mirroring)     │
 │  Cloud NAT (inspected egress)                               │
 └───────────────────────┬─────────────────────────────────────┘
                         │  (Serverless VPC connector / VPC peering / Shared VPC)
                         ▼
 ┌─────────────── Private backend  (baseline VPC 10.0.0.0/16) ─────────────────┐
 │  [ Cloud Run ]  ingress = internal-and-cloud-load-balancing (LB only)         │
 │     └── (optionally fronted by Identity-Aware Proxy for authentication)        │
 │  Cloud SQL (--no-assign-ip)  via Private Service Access   ·  admin by allowlist │
 └────────────────────────────────────────────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder       | Example          | Meaning                                  |
| ----------------- | ---------------- | ---------------------------------------- |
| `PROJECT`         | `perimeter-prod` | Project id                               |
| `REGION`          | `us-central1`    | Target region                            |
| `app.example.com` | —                | Public hostname                          |

```bash
export PROJECT=perimeter-prod REGION=us-central1
gcloud config set project $PROJECT
```

---

## 1. Deploy the private backend (Cloud Run, LB-only ingress)

Cloud Run is the recommended compute for a public app: managed, scales to zero,
no node to patch. Restrict its ingress so **only the load balancer** can reach it.

```bash
gcloud run deploy perimeter-app --image <REGION-docker.pkg.dev/...> --region $REGION \
  --no-allow-unauthenticated \
  --ingress internal-and-cloud-load-balancing \
  --vpc-egress all-traffic --network net-perimeter --subnet snet-app
```

`--ingress internal-and-cloud-load-balancing` means public clients cannot hit the
`run.app` URL directly; they must come through the load balancer. `--vpc-egress`
routes the app's outbound through your VPC (so Cloud NGFW/NAT applies), and it
reaches **Cloud SQL** over the baseline's private IP.

---

## 2. The web gateway (global external Application LB) + Cloud CDN

```bash
# Serverless NEG pointing at the Cloud Run service
gcloud compute network-endpoint-groups create neg-app --region $REGION \
  --network-endpoint-type serverless --cloud-run-service perimeter-app

gcloud compute backend-services create bes-app --global \
  --load-balancing-scheme EXTERNAL_MANAGED --enable-cdn
gcloud compute backend-services add-backend bes-app --global \
  --network-endpoint-group neg-app --network-endpoint-group-region $REGION

# Google-managed cert + URL map + HTTPS proxy + global forwarding rule
gcloud compute ssl-certificates create cert-app --domains app.example.com --global
gcloud compute url-maps create um-app --default-service bes-app
gcloud compute target-https-proxies create hp-app --url-map um-app --ssl-certificates cert-app
gcloud compute addresses create ip-app --global
gcloud compute forwarding-rules create fr-app --global \
  --target-https-proxy hp-app --ports 443 --address ip-app
```

Point your DNS `app.example.com` at the reserved global IP (`gcloud compute
addresses describe ip-app --global`).

---

## 3. The WAF (Cloud Armor)

A security policy with the preconfigured OWASP rule set, a rate-limit rule, and
adaptive protection — attached to the backend service.

```bash
gcloud compute security-policies create armor-app \
  --description "edge WAF for perimeter-app"

# OWASP CRS (SQLi/XSS/LFI/RFI...) via preconfigured expressions
gcloud compute security-policies rules create 1000 --security-policy armor-app \
  --expression "evaluatePreconfiguredWaf('sqli-v33-stable') || evaluatePreconfiguredWaf('xss-v33-stable')" \
  --action deny-403

# Per-IP rate limiting
gcloud compute security-policies rules create 2000 --security-policy armor-app \
  --action throttle --rate-limit-threshold-count 100 --rate-limit-threshold-interval-sec 60 \
  --conform-action allow --exceed-action deny-429 --enforce-on-key IP --src-ip-ranges "*"

# Layer-7 adaptive DDoS protection
gcloud compute security-policies update armor-app --enable-layer7-ddos-defense

# Attach to the backend
gcloud compute backend-services update bes-app --global --security-policy armor-app
```

Enable **Bot Management** / reCAPTCHA rules if you see automated abuse. Start new
custom rules in **preview** (`--preview`), review the logs, then enforce.

---

## 4. The firewall (Cloud NGFW) + egress control

The baseline already default-denies ingress/egress and allows egress only to the
Google restricted VIP. For a public app that must reach specific external APIs,
add FQDN/named egress allows in a **Cloud NGFW firewall policy**, and optionally
mirror traffic to **Cloud IDS** for intrusion detection.

```bash
# Example: allow egress to an approved FQDN set, deny the rest (already default-denied)
gcloud compute network-firewall-policies create fp-edge --global
gcloud compute network-firewall-policies rules create 1000 --firewall-policy fp-edge \
  --global-firewall-policy \
  --action allow --direction EGRESS --layer4-configs tcp:443 \
  --dest-fqdns api.stripe.com --enable-logging
gcloud compute network-firewall-policies associations create --name fp-edge-net \
  --firewall-policy fp-edge --network net-perimeter --global-firewall-policy
```

Keep **Cloud NAT** for any non-Google egress so backends never get public IPs.

---

## Recommended pattern for hosting a public app

The cleanest, lowest-ops GCP stack:

```
DNS  →  Global External App LB (+ Cloud Armor + Cloud CDN)  →  Serverless NEG  →  Cloud Run (private)
                                                                               →  Cloud SQL (private IP)
```

- **Compute: Cloud Run** with `--ingress internal-and-cloud-load-balancing` — the
  app is only reachable through the LB, scales to zero, zero servers. (Use **GKE
  Autopilot** + Gateway/Ingress with Cloud Armor if you need Kubernetes; **MIGs**
  for VMs.)
- **One global entry point**: the external Application LB with **Cloud Armor**
  (WAF + DDoS) and **Cloud CDN** for caching + TLS with **Google-managed certs**.
- **State** in **Cloud SQL** (private IP via Private Service Access) and
  **Memorystore**, from the baseline.
- **Secrets** in **Secret Manager**, read over Private Google Access with a
  dedicated service account.
- **Autoscaling** is automatic (Cloud Run); the LB + CDN absorb spikes.

Everything public-facing is a managed Google edge service; the only compute you
run has no public IP and only trusts the load balancer.

---

## Public apps that need authentication

### A. Identity-Aware Proxy (recommended for "public but authenticated")
**IAP** sits on the load balancer and authenticates every request **before** it
reaches the backend — no app code, no VPN. Users sign in with Google/Workspace
(or external identities via **Identity Platform**); you grant the
*IAP-secured Web App User* role to who may enter.

```bash
gcloud iap web enable --resource-type=backend-services --service=bes-app
gcloud iap web add-iam-policy-binding --resource-type=backend-services --service=bes-app \
  --member="user:alice@example.com" --role="roles/iap.httpsResourceAccessor"
```
IAP is the canonical GCP answer for internal/employee apps that must be reachable
from anywhere while staying fully authenticated.

To sign users in with your own IdP instead of Google accounts, connect IAP to a
**Workforce Identity Federation** pool. The example is Okta; pick your IdP under
**Your values** to fill in its issuer, then complete the `<…>` parts. Create the
pool's OAuth client (`gcloud iam oauth-clients create`, redirect URI
`https://iap.googleapis.com/v1/oauth/clientIds/<wif-client-id>:handleRedirect`)
before the IAP settings step.

```bash
# Sign-in IdP: Okta. Workforce pools belong to the organization.
gcloud iam workforce-pools create perimeter-users --organization=<org-id> \
  --location=global --display-name="Perimeter users"
gcloud iam workforce-pools providers create-oidc okta \
  --workforce-pool=perimeter-users --location=global \
  --issuer-uri="https://<your-org>.okta.com/oauth2/default" \
  --client-id="<client-id>" --client-secret-value="<client-secret>" \
  --web-sso-response-type="code" \
  --web-sso-assertion-claims-behavior="merge-user-info-over-id-token-claims" \
  --attribute-mapping="google.subject=assertion.sub,google.email=assertion.email"
cat > iap_settings.yaml <<EOF
access_settings:
  identity_sources: ["WORKFORCE_IDENTITY_FEDERATION"]
  workforce_identity_settings:
    workforce_pools: ["locations/global/workforcePools/perimeter-users"]
    oauth2:
      client_id: "<wif-client-id>"
      client_secret: "<wif-client-secret>"
EOF
gcloud iap settings set iap_settings.yaml --project=$PROJECT \
  --resource-type=compute --service=bes-app
rm iap_settings.yaml
gcloud iap web add-iam-policy-binding --resource-type=backend-services --service=bes-app \
  --member="principalSet://iam.googleapis.com/locations/global/workforcePools/perimeter-users/*" \
  --role="roles/iap.httpsResourceAccessor"
```

### B. Public sign-up / customer identity
Use **Identity Platform** (GCIP) for sign-up, social, SAML/OIDC, MFA — either via
IAP's external-identity integration or validated in-app.

### C. APIs
Front with **API Gateway** or **Apigee** and validate JWTs from Google/any OIDC;
apply quotas and keys there.

> Keep **Cloud Armor** in front regardless, and keep Cloud Run ingress restricted
> to the load balancer. IAP + Cloud Armor together give you WAF **and**
> authentication at the edge.

---

## Enable edge logging

Keep the [baseline network/audit logging](README.md#6a-enable-logging). The
baseline Terraform module creates the regional log bucket, audit settings and
network logging, not the public-edge services. Enable load-balancer logging
explicitly; **Cloud Armor decision logs are part of those request logs**:

```bash
gcloud compute backend-services update bes-app --global \
  --enable-logging --logging-sample-rate=1.0
# Only when you created a Cloud NAT configuration:
gcloud compute routers nats update <nat-config-name> --router=<router-name> \
  --region="$REGION" --enable-logging --log-filter=ALL
# Enable logging on each relevant network-firewall-policy allow/deny rule.
gcloud compute network-firewall-policies rules update 1000 \
  --firewall-policy=fp-edge --global-firewall-policy --enable-logging

EDGE_FILTER='resource.type="http_load_balancer" OR (resource.type="cloud_run_revision" AND resource.labels.service_name="perimeter-app") OR log_id("compute.googleapis.com/nat_flows")'
gcloud logging sinks create perimeter-edge-logs \
  "logging.googleapis.com/projects/$PROJECT/locations/$REGION/buckets/perimeter-logs" \
  --log-filter="$EDGE_FILTER"
```

Cloud Run automatically emits request logs and container **stdout/stderr**;
emit structured JSON to correlate application records with request traces, and
do not log authorization headers, tokens or secrets. Do not assume the
baseline's network/audit-only sink retains those application/request logs:
the additional sink above routes them to its **30-day** regional bucket.
Built-in logging buckets/sinks keep their own retention settings and copies.
The destination is a same-project Cloud Logging bucket, so no extra writer IAM
grant is needed; cross-project destinations require explicit writer permissions.

In the console, **Network services ▸ Load balancing ▸ Backend configuration**
→ enable logging and set the sample rate; **Cloud Run ▸ Service ▸ Logs** shows
request/container records. **Log Router** → create the edge sink above to the
baseline bucket. Configure logging on deployed Cloud NAT and firewall-policy
rules as well. Enable Cloud IDS logs separately if IDS is deployed.

Generate the normal and WAF-blocked requests below. Query the dedicated bucket
as an authorized Logs View Accessor and verify recent request/application/NAT
records, including the **enforcedSecurityPolicy** / action for the WAF request:

```bash
gcloud logging read "$EDGE_FILTER" --project="$PROJECT" \
  --bucket=perimeter-logs --location="$REGION" --view=_AllLogs \
  --freshness=1h --limit=20 --format=json
```

A sample rate of 1 enables all eligible LB request logs; it does not make
delivery synchronous or guarantee every packet is logged. Lower it only after
reviewing investigation requirements and costs. Existing baseline firewall
logging still captures explicit network decisions.

---

## Guardrails

- **Cloud Armor**: preconfigured OWASP rules, rate limiting, **adaptive
  protection** (L7 DDoS), and (optionally) Bot Management; log to Cloud Logging
  and alert on deny spikes.
- **Cloud Armor edge/network DDoS** and **Google Cloud Armor Managed Protection**
  for larger apps.
- **Org policy** (from the baseline): keep `compute.vmExternalIpAccess` denied and
  `sql.restrictPublicIp` enforced — the backend must stay private.
- Require **IAP** or an auth tier on internal apps; enable **VPC Service
  Controls** so data can't be pulled to an outside project even if the app is
  compromised.
- **TLS 1.2+**, Google-managed certs, HTTP→HTTPS redirect.

---

## Verify the edge

```bash
# 1. Public app reachable through the LB:
curl -sI https://app.example.com | head -1                 # 200 (or 302 to IAP login)
# 2. The Cloud Run URL is NOT publicly reachable:
curl -sI https://perimeter-app-xxxx.a.run.app | head -1    # 403 / 404 (LB-only ingress)
# 3. Cloud Armor blocks an attack pattern:
curl -s "https://app.example.com/?q=' OR 1=1--" -o /dev/null -w '%{http_code}\n'   # 403
# 4. Backend/Cloud SQL have no public IP (baseline §7 checks still hold).
```

---

## Teardown

Delete from the front end inwards: each load balancer part can only be removed
once nothing refers to it. This leaves the private baseline untouched.

Stop edge log routing only if no longer needed
(`gcloud logging sinks delete perimeter-edge-logs`); retained records stay in
the baseline bucket. Keep that bucket and baseline audit settings, and export
any evidence you must preserve before destroying them.

```bash
# Front end first: forwarding rule -> HTTPS proxy -> URL map -> backend service -> NEG
gcloud compute forwarding-rules delete fr-app --global -q
gcloud compute target-https-proxies delete hp-app --global -q
gcloud compute url-maps delete um-app --global -q
gcloud compute backend-services delete bes-app --global -q
gcloud compute network-endpoint-groups delete neg-app --region $REGION -q
gcloud compute ssl-certificates delete cert-app --global -q
gcloud compute addresses delete ip-app --global -q

# The WAF policy (deletable once no backend service uses it)
gcloud compute security-policies delete armor-app -q

# Egress firewall policy: remove its association with the network, then the policy
gcloud compute network-firewall-policies associations delete --name fp-edge-net \
  --firewall-policy fp-edge --global-firewall-policy
gcloud compute network-firewall-policies delete fp-edge --global -q

# The backend itself
gcloud run services delete perimeter-app --region $REGION -q
```

Deleting the backend service also switches off IAP for it. Remove the
`app.example.com` DNS record as well, so the name stops pointing at a released
address.

---

## Doing it by hand (Google Cloud console)

### A. Private backend
1. **Cloud Run ▸ Deploy container** → your image, Region. **Authentication** =
   *Require authentication* (not "allow unauthenticated"). **Networking** →
   Ingress **Internal and Cloud Load Balancing**; connect to VPC `net-perimeter`
   / `snet-app`, egress **All traffic**. Deploy.

### B. Web gateway (external Application LB) + CDN
2. **Network services ▸ Load balancing ▸ Create load balancer** → **Application
   Load Balancer (HTTP/S)**, **Public facing (external)**, **Global**.
   - **Frontend**: HTTPS, reserve a **global static IP**, create a
     **Google-managed certificate** for `app.example.com`.
   - **Backend**: **Create a backend service** → backend type **Serverless network
     endpoint group** → point the NEG at the Cloud Run service; tick **Enable
     Cloud CDN**.
   Create, then set DNS `app.example.com` → the reserved IP.

### C. WAF (Cloud Armor)
3. **Network Security ▸ Cloud Armor ▸ Create policy** → `armor-app`. Add a rule
   using **preconfigured WAF rules** (`sqli`, `xss`, …) with action **Deny 403**;
   add a **Rate limiting** rule; enable **Adaptive Protection**. In **Targets**,
   attach it to the `bes-app` backend service.

### D. Firewall / egress
4. **VPC network ▸ Firewall policies** → create a policy with an **egress allow**
   to approved FQDNs/ports and associate it with `net-perimeter`. Keep **Cloud
   NAT** for non-Google egress. (Optional: **Network Security ▸ Cloud IDS** to
   mirror and inspect.)

### E. Authentication (IAP)
5. **Security ▸ Identity-Aware Proxy** → toggle **IAP on** for the `bes-app`
   backend service (configure the OAuth consent screen if prompted). Then **Add
   principal** → the users/groups allowed, role **IAP-secured Web App User**.

### F. Verify
6. Browse `https://app.example.com` (app or IAP login); hit the raw `run.app` URL
   (**blocked**); send a SQLi-looking query (**403** from Cloud Armor); confirm
   Cloud Run shows ingress **Internal and Cloud Load Balancing** and Cloud SQL has
   **no public IP**.

### G. Teardown
7. **Network services ▸ Load balancing** → select the load balancer → **Delete**,
   ticking the backend service `bes-app` so it is removed with it. Then delete
   the network endpoint group `neg-app` and the certificate `cert-app`, and
   under **VPC network ▸ IP addresses** release `ip-app`.
8. **Network Security ▸ Cloud Armor** → delete `armor-app`.
9. **VPC network ▸ Firewall policies** → open `fp-edge` → remove its association
   with `net-perimeter` → **Delete** the policy.
10. **Cloud Run** → select `perimeter-app` → **Delete**. Finally remove the
    `app.example.com` DNS record.

---

## What it costs

| Component                                   | List price                                                              | About per month |
| ------------------------------------------- | ----------------------------------------------------------------------- | --------------- |
| Global external Application Load Balancer   | $0.025/hour for the first five forwarding rules + $0.008/GiB each way    | $18.25          |
| Cloud Armor Standard                        | $5 per policy + $1 per rule + $0.75 per million requests                 | $7 with the two rules in §3 |
| Cloud Run, request-based billing            | $0.000024 per vCPU-second + $0.0000025 per GiB-second + $0.40 per million requests. Each month the first 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests are free | $0 while idle   |
| Cloud CDN                                   | $0.08/GiB served from cache (North America, first 10 TiB) + $0.01/GiB cache fill + $0.0075 per 10,000 lookups | By usage        |
| Cloud NGFW Standard, for the FQDN rule in §4 | $0.0193 per GiB of traffic it evaluates. Essentials rules are free        | $1.93 per 100 GiB |
| Cloud IDS endpoint (optional)               | $1.50/hour + $0.07/GB                                                    | $1,095          |
| LB/Cloud Armor and Cloud Run logs            | $0.50/GiB after the first 50 GiB per project each month; sampling and duplicate copies affect volume | By usage |
| NAT and firewall logs                        | $0.25/GiB, with no free allotment                                        | By usage        |

The load balancer and Cloud Armor are about $25 a month before traffic and logging, and a
Cloud Run backend costs nothing while idle. Cloud IDS is the one large fixed
cost, and it is optional.

> List prices in US dollars for us-central1 (Iowa), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [Google Cloud pricing calculator](https://cloud.google.com/products/calculator) before you budget.

---

## Checklist

- [ ] Backend (Cloud Run/GKE/MIG) ingress is restricted to the load balancer; no public `run.app`/node access.
- [ ] Global external Application LB is the only public entry point; Google-managed TLS; Cloud CDN on.
- [ ] **Cloud Armor** policy (OWASP preconfigured rules + rate limit + adaptive protection) attached to the backend.
- [ ] Cloud NGFW/firewall policy controls egress; Cloud NAT keeps backends IP-less; optional Cloud IDS.
- [ ] Backend reaches Cloud SQL over **private IP**; secrets via Secret Manager; baseline org policies intact.
- [ ] Authenticated apps use **IAP** (or Identity Platform / API Gateway for APIs).
- [ ] Cloud Armor logging + alerts; TLS 1.2+; HTTP→HTTPS redirect.
- [ ] LB/WAF, Cloud Run and deployed NAT/firewall logs reach the retained bucket with verified decisions and narrow reader access.
- [ ] Verification above passes.

---

## Trademarks

"Google Cloud" and the Google Cloud logo are trademarks of Google LLC. The badge
in this document is a simplified, stylized representation used only to identify
the platform this guide targets — it is **not** an official Google asset.
