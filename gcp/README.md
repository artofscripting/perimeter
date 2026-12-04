<img src="logo.svg" alt="Google Cloud" height="48">

# GCP — Locked-Down VPC, Access Restricted to a Known IP Allowlist

This guide builds a Google Cloud environment where:

1. **Every asset lives inside one VPC** — no VM has an external IP by default.
2. **There is no bastion/jump host.** Instead, *all* ingress is restricted to a
   single, centrally-managed **allowlist of known IP/CIDR ranges** (your offices,
   VPNs, admin workstations). The allowlist is defined once — as the
   `--source-ranges` of a dedicated firewall rule (and, at org scale, a
   **hierarchical firewall policy**) — and is the only thing any ingress rule
   trusts, so the perimeter is one object to edit.
3. **All Google services are reached privately from inside the VPC** —
   **Private Google Access** and **Private Service Connect** let VMs with no
   external IP reach Google APIs and managed services over internal IPs, and
   **VPC Service Controls** draws a control-plane perimeter so data can't be
   pulled to the public internet even with valid credentials.

The same known set also gates the Google Cloud console and APIs, which no
firewall rule covers: see [Lock the console and APIs to the allowlist](#lock-the-console-and-apis-to-the-allowlist).

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (Google Cloud console)](#doing-it-by-hand-google-cloud-console).
>
> **Prefer infrastructure as code?** The same build is a Terraform module: see
> [Build it with Terraform](#build-it-with-terraform).

---

## Reference architecture

```mermaid
flowchart TB
  known["Known networks: HQ, VPN, admins"] --> allow["Firewall source ranges<br/>Single IP allowlist"]
  subgraph vpc["VPC: net-perimeter"]
    subgraph appnet["snet-app: 10.0.1.0/24"]
      app["Compute VMs<br/>No external IP"]
      pga["Private Google Access"]
    end
    psc["Private Service Connect<br/>Google APIs"]
    psa["Private Service Access<br/>Private peering"]
    dns["Cloud DNS private zone"]
    app --> psc
    app --> psa
    app -.-> pga
  end
  allow -->|Firewall ingress| app
  psc --> apis["Google APIs<br/>VPC Service Controls"]
  psa --> sql["Cloud SQL<br/>Private IP"]
```

<details>
<summary>Text version of the diagram</summary>

```
   Known networks only                 ┌──────────────────────────────────────────────┐
   ┌─────────────────────┐             │             VPC  net-perimeter                 │
   │ HQ    203.0.113.0/24 │            │                                                │
   │ VPN   198.51.100.7/32│──┐         │  ┌──────────────────────────────────────────┐ │
   │ Admin 192.0.2.10/32  │  │ allow   │  │ subnet snet-app 10.0.1.0/24                 │ │
   └─────────────────────┘  │ only    │  │  [VMs] no external IP                        │ │
            │                └────────▶│  │  Private Google Access = ON                  │ │
            │  (or Cloud VPN /          │  └───────────────────┬────────────────────────┘ │
            │   Interconnect, or IAP)   │                      │                           │
            └──────────────────────────▶│  ┌───────────────────▼────────────────────────┐ │
   Firewall rule "allow-allowlist"      │  │ Private Service Connect endpoint             │ │
   source-ranges = the known set        │  │  -> all Google APIs via 10.0.x PSC address    │ │
   (+ hierarchical FW policy at org)    │  │ Private Service Access (peering) -> Cloud SQL │ │
                                         │  └────────────────────────────────────────────┘ │
                                         │  Cloud DNS private zone  +  VPC Service Controls │
                                         └──────────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder   | Example                              | Meaning                        |
| ------------- | ------------------------------------ | ------------------------------ |
| `PROJECT`     | `perimeter-prod`                     | Project id                     |
| `REGION`      | `us-central1`                        | Target region                  |
| The allowlist | `203.0.113.0/24`, `198.51.100.7/32`  | Your known-good source ranges  |

```bash
export PROJECT=perimeter-prod
export REGION=us-central1
gcloud config set project $PROJECT
```

---

## 1. Create the VPC and subnet (with Private Google Access)

Use a **custom-mode** VPC so no default-open subnets or rules are created.

```bash
gcloud compute networks create net-perimeter --subnet-mode=custom

gcloud compute networks subnets create snet-app \
  --network=net-perimeter --region=$REGION \
  --range=10.0.1.0/24 \
  --enable-private-ip-google-access      # VMs with no external IP reach Google APIs
```

`--enable-private-ip-google-access` is what lets an internal-only VM call
`storage.googleapis.com`, `secretmanager.googleapis.com`, etc. without an
external IP.

---

## 2. The allowlist — the single "known set of IP/CIDRs"

GCP firewall rules take the known set as `--source-ranges`. Keep it in one place
by defining the allowlist as a shell variable (and, below, a reusable firewall
*policy* so org/folder scope shares the same list), and let every ingress rule
read from it.

```bash
# The one known set. Edit here; re-apply the rules below to roll it out.
ALLOWLIST="203.0.113.0/24,198.51.100.7/32,192.0.2.10/32"
```

### Start from default-deny

Custom VPCs have no allow rules, but add explicit low-priority denies so intent
is auditable and nothing slips through a future high-priority mistake:

```bash
gcloud compute firewall-rules create deny-all-ingress \
  --network=net-perimeter --direction=INGRESS --action=DENY \
  --rules=all --source-ranges=0.0.0.0/0 --priority=65534

gcloud compute firewall-rules create deny-all-egress \
  --network=net-perimeter --direction=EGRESS --action=DENY \
  --rules=all --destination-ranges=0.0.0.0/0 --priority=65534
```

### Allow ingress only from the known set

```bash
gcloud compute firewall-rules create allow-allowlist-mgmt \
  --network=net-perimeter --direction=INGRESS --action=ALLOW \
  --rules=tcp:22,tcp:3389,tcp:443 \
  --source-ranges="$ALLOWLIST" \
  --target-tags=perimeter --priority=1000
```

Tag workload VMs with `--tags=perimeter` so this rule applies to them. **No rule
uses `0.0.0.0/0` as an allowed source** — the only allowed sources are the known
ranges.

### Allow needed egress (Google APIs + internal) — still no open egress

```bash
# Private Google Access uses the restricted VIP range 199.36.153.4/30
gcloud compute firewall-rules create allow-egress-google-apis \
  --network=net-perimeter --direction=EGRESS --action=ALLOW \
  --rules=tcp:443 --destination-ranges=199.36.153.4/30 \
  --target-tags=perimeter --priority=1000

gcloud compute firewall-rules create allow-internal \
  --network=net-perimeter --direction=INGRESS --action=ALLOW \
  --rules=all --source-ranges=10.0.0.0/16 --priority=1000

# The egress deny above also covers private destinations, so allow those: the
# VPC itself (which holds the Private Service Connect endpoint from §3b) and
# the managed-services range that §3c reserves for Cloud SQL.
gcloud compute firewall-rules create allow-egress-internal \
  --network=net-perimeter --direction=EGRESS --action=ALLOW \
  --rules=all --destination-ranges=10.0.0.0/16,10.10.0.0/16 --priority=1000
```

### Org/folder scale — one hierarchical policy as the shared allowlist

To make the known set a single object enforced across many projects:

```bash
gcloud compute firewall-policies create \
  --organization=<ORG_ID> --short-name=perimeter-allowlist

gcloud compute firewall-policies rules create 1000 \
  --firewall-policy=<POLICY_ID> --action=allow --direction=INGRESS \
  --layer4-configs=tcp:22,tcp:3389,tcp:443 \
  --src-ip-ranges="$ALLOWLIST"

gcloud compute firewall-policies associations create \
  --firewall-policy=<POLICY_ID> --organization=<ORG_ID>
```

Editing this one policy changes the allowlist for every associated
project/folder at once.

> **To reach internal-only VMs without any public ingress**, use **IAP TCP
> forwarding** (`gcloud compute ssh --tunnel-through-iap`) — add an ingress allow
> for IAP's range `35.235.240.0/20` instead of exposing 22 publicly — or a
> **Cloud VPN / Interconnect**, in which case the allowlist is your on-prem /
> client CIDRs and admin traffic arrives over the tunnel.

---

## 3. Private access to Google services ("accessed locally to the VPC")

Three complementary mechanisms:

### 3a. Private Google Access + restricted VIP (API calls stay internal)

Route `*.googleapis.com` to the **restricted VIP** `199.36.153.4/30` and back it
with a private DNS zone, so API traffic never touches a public IP:

```bash
# Route the restricted VIP via the default internet gateway (internal path)
gcloud compute routes create route-restricted-apis \
  --network=net-perimeter --destination-range=199.36.153.4/30 \
  --next-hop-gateway=default-internet-gateway --priority=1000

# Private DNS: make googleapis.com resolve to the restricted VIP
gcloud dns managed-zones create zone-googleapis \
  --dns-name=googleapis.com. --networks=net-perimeter \
  --visibility=private --description="restricted googleapis"

gcloud dns record-sets create restricted.googleapis.com. --zone=zone-googleapis \
  --type=A --ttl=300 --rrdatas=199.36.153.4,199.36.153.5,199.36.153.6,199.36.153.7
gcloud dns record-sets create "*.googleapis.com." --zone=zone-googleapis \
  --type=CNAME --ttl=300 --rrdatas=restricted.googleapis.com.
```

### 3b. Private Service Connect endpoint for all Google APIs

A single internal PSC endpoint address for the Google API bundle:

```bash
gcloud compute addresses create psc-google-apis \
  --global --purpose=PRIVATE_SERVICE_CONNECT --addresses=10.0.0.100 \
  --network=net-perimeter

# An endpoint name for Google APIs allows only lowercase letters and digits
# (at most 20, starting with a letter), so no hyphens here.
gcloud compute forwarding-rules create pscgoogleapis \
  --global --network=net-perimeter --address=psc-google-apis \
  --target-google-apis-bundle=all-apis
```

### 3c. Private Service Access for managed databases (Cloud SQL, etc.)

Cloud SQL, Memorystore and similar are reached over a peered private range:

```bash
gcloud compute addresses create google-managed-services \
  --global --purpose=VPC_PEERING --addresses=10.10.0.0 --prefix-length=16 \
  --network=net-perimeter

gcloud services vpc-peerings connect \
  --service=servicenetworking.googleapis.com \
  --ranges=google-managed-services --network=net-perimeter

# Cloud SQL with a PRIVATE IP only (no public IP)
gcloud sql instances create sql-perimeter \
  --database-version=POSTGRES_15 --region=$REGION \
  --network=net-perimeter --no-assign-ip --tier=db-custom-1-3840
```

`--no-assign-ip` means the instance has no public address; it is reachable only
from inside the VPC over the peered range.

---

## 4. VPC Service Controls — the control-plane perimeter

Firewalls stop packets; **VPC Service Controls** stops data exfiltration at the
API layer, so even valid credentials can't copy a bucket to a project outside the
perimeter. Draw a **service perimeter** around the project and its services:

```bash
# Requires an Access Context Manager policy on the org. Perimeter and access
# level names take letters, digits and underscores only (no hyphens).
gcloud access-context-manager perimeters create perimeter_prod \
  --title="perimeter-prod" --resources=projects/<PROJECT_NUMBER> \
  --restricted-services=storage.googleapis.com,sqladmin.googleapis.com,secretmanager.googleapis.com,logging.googleapis.com \
  --policy=<ACCESS_POLICY_ID>
```

Pair it with an **access level** that only admits your known IP ranges, so the
same allowlist governs the control plane:

```bash
cat > /tmp/allowlist-level.yaml <<'YAML'
- ipSubnetworks:
    - 203.0.113.0/24
    - 198.51.100.7/32
    - 192.0.2.10/32
YAML
gcloud access-context-manager levels create known_ips \
  --title="Known IPs" --basic-level-spec=/tmp/allowlist-level.yaml \
  --policy=<ACCESS_POLICY_ID>
```

Attach the level to the perimeter, so calls to the restricted services that
come from outside it are admitted only from the known ranges:

```bash
gcloud access-context-manager perimeters update perimeter_prod \
  --add-access-levels=known_ips --policy=<ACCESS_POLICY_ID>
```

### Lock the console and APIs to the allowlist

The perimeter only guards the services it lists. To gate the Google Cloud
console and every Google Cloud API, `gcloud` included, bind the same access
level to the group your administrators sign in with:

```bash
# The binding takes the group's ID rather than its address
GROUP_ID=$(gcloud identity groups describe <admins-group@example.com> \
  --format='value(name)' | cut -d/ -f2)

gcloud access-context-manager cloud-bindings create \
  --group-key="$GROUP_ID" \
  --level=accessPolicies/<ACCESS_POLICY_ID>/accessLevels/known_ips \
  --organization=<ORG_ID>
```

Members of that group can then use the console and the APIs only from the known
ranges. Creating a binding needs the Cloud Access Binding Admin role
(`roles/accesscontextmanager.gcpAccessAdmin`) on the organization.

> **A binding can lock administrators out.** Keep at least one organization
> administrator in a group that has no binding, and try the level on a small
> test group before the real one. [If you get locked out](#if-you-get-locked-out)
> covers the recovery.
>
> A binding applies to the people in the group. Workloads that authenticate as
> service accounts are governed by the VPC Service Controls perimeter instead,
> so list every service that holds data there.

---

## 5. Private DNS for your own names

```bash
gcloud dns managed-zones create zone-internal \
  --dns-name=internal.perimeter. --networks=net-perimeter \
  --visibility=private --description="internal names"

gcloud dns record-sets create app.internal.perimeter. --zone=zone-internal \
  --type=A --ttl=300 --rrdatas=10.0.1.10
```

---

## 6. Deny public exposure by policy (defense in depth)

Use **Organization Policy** constraints so no future change can expose assets:

```bash
# No external IPs on VMs. This one is a list constraint, so it takes a policy
# file that denies every value rather than a simple on/off.
cat > /tmp/no-external-ip.yaml <<'YAML'
constraint: constraints/compute.vmExternalIpAccess
listPolicy:
  allValues: DENY
YAML
gcloud resource-manager org-policies set-policy /tmp/no-external-ip.yaml --project=$PROJECT
# Restrict/forbid public IPs on Cloud SQL
gcloud resource-manager org-policies enable-enforce \
  sql.restrictPublicIp --project=$PROJECT
# Prevent public access to buckets / disable domain-restricted sharing bypass
gcloud resource-manager org-policies enable-enforce \
  storage.publicAccessPrevention --project=$PROJECT
# Restrict which VPCs/shared-VPCs and remove default network at project creation
gcloud resource-manager org-policies enable-enforce \
  compute.skipDefaultNetworkCreation --project=$PROJECT
```

Combine with IAM least privilege and the VPC-SC perimeter from §4.

---

## 6a. Enable logging

Enable **VPC Flow Logs**, **Firewall Rules Logging** on every explicit
allow/deny rule, and **Cloud DNS query logging**. Admin Activity, System Event
and Policy Denied audit logs are automatic; enable **Data Access audit logs**
for Compute, Storage, Cloud SQL Admin and Secret Manager explicitly. The
Terraform module enables these sources and routes them to a dedicated,
regional **Cloud Logging bucket** with **30-day retention**.

VPC Flow Logs are sampled, aggregated traffic metadata, **not packet capture**.
The module uses a 5-second aggregation interval and a **0.5 secondary sampling
rate** (`flow_log_sampling`), with metadata included. Even a value of 1 does not
remove Google's primary sampling. Use firewall decision logs to investigate
allow/deny decisions; no source guarantees a record for every packet.

For the CLI build:

```bash
gcloud services enable logging.googleapis.com --project="$PROJECT"
gcloud compute networks subnets update snet-app --region="$REGION" \
  --enable-flow-logs --logging-aggregation-interval=interval-5-sec \
  --logging-flow-sampling=0.5 --logging-metadata=include-all
for RULE in deny-all-ingress deny-all-egress allow-allowlist-mgmt allow-internal \
  allow-egress-google-apis allow-egress-internal; do
  gcloud compute firewall-rules update "$RULE" \
    --enable-logging --logging-metadata=include-all
done
gcloud dns policies create perimeter-dns-logging \
  --networks=net-perimeter --enable-logging

# Requires jq. Preserve IAM bindings, etag, existing audit settings and exemptions.
gcloud projects get-iam-policy "$PROJECT" --format=json > project-iam.json
jq 'reduce ["compute.googleapis.com","storage.googleapis.com",
 "sqladmin.googleapis.com","secretmanager.googleapis.com"][] as $service
 (.;
   .auditConfigs = ((.auditConfigs // []) as $configs |
     ($configs | map(select(.service != $service))) +
     [(($configs | map(select(.service == $service)) | first) //
       {service:$service,auditLogConfigs:[]}) |
       .auditLogConfigs = ((.auditLogConfigs // []) +
         [{logType:"ADMIN_READ"},{logType:"DATA_READ"},{logType:"DATA_WRITE"}] |
         unique_by(.logType))]))' project-iam.json > project-iam-with-audit.json
# Review the diff first; this is a project-wide IAM change.
gcloud projects set-iam-policy "$PROJECT" project-iam-with-audit.json

gcloud logging buckets create perimeter-logs --location="$REGION" \
  --retention-days=30 --description="Perimeter audit and network logs"
LOG_FILTER='log_id("cloudaudit.googleapis.com/activity") OR log_id("cloudaudit.googleapis.com/system_event") OR log_id("cloudaudit.googleapis.com/policy") OR log_id("cloudaudit.googleapis.com/data_access") OR log_id("compute.googleapis.com/vpc_flows") OR log_id("compute.googleapis.com/firewall") OR log_id("dns.googleapis.com/dns_queries")'
gcloud logging sinks create perimeter-logs \
  "logging.googleapis.com/projects/$PROJECT/locations/$REGION/buckets/perimeter-logs" \
  --log-filter="$LOG_FILTER"
```

If another DNS policy is already associated with the VPC, enable logging on it
rather than creating a conflicting second policy. The CLI IAM merge preserves
existing exemptions: review them so intended principals are actually logged.
Terraform's `google_project_iam_audit_config` is **authoritative per service**;
import and reconcile existing audit settings/exemptions before adopting an
existing project. It does not rewrite unrelated IAM role bindings.

The deployer needs network/DNS administration, **Logging Config Writer** and
permission to update the project's IAM/audit policy. Give investigators
**Logs View Accessor** on the dedicated bucket's `_AllLogs` view, not project
Owner. Ordinary Logs Viewer does not automatically grant access to private
Data Access logs. This sink targets a Cloud Logging bucket **in the same
project**, so no additional writer IAM grant is needed. A cross-project bucket
would require granting its writer **Logging Bucket Writer** at the destination.

The bucket has no public object endpoint. Authorized clients reach the Logging
API using the existing private Google API path. Include
`logging.googleapis.com` in the VPC Service Controls perimeter from §4 to gate
log reads as well; a log sink alone is not a network access restriction.
Existing `_Required` and `_Default` sinks/buckets remain intact: `_Required`
retains its required audit logs for **400 days**, and `_Default` keeps its own
retention/exclusions. Copies in more than one bucket can add storage charges.

Generate §7's test connections, a DNS query and a harmless authenticated
Storage or Secret Manager read, then verify actual delivery:

```bash
gcloud logging sinks describe perimeter-logs
gcloud logging buckets describe perimeter-logs --location="$REGION"
gcloud logging read "$LOG_FILTER" --project="$PROJECT" \
  --bucket=perimeter-logs --location="$REGION" --view=_AllLogs \
  --freshness=1h --limit=20 --format=json
```

Allow several minutes and compare timestamps/source identities. Check for
both allowed and denied **firewall** decisions, DNS queries and the expected
Data Access event; an Enabled flag or an empty bucket is not proof of delivery.
Cloud SQL Admin API auditing is not PostgreSQL statement auditing, and a sink
does not install a VM/application logging agent. See
[VPC Flow Logs](https://cloud.google.com/vpc/docs/flow-logs),
[Data Access audit configuration](https://cloud.google.com/logging/docs/audit/configure-data-access)
and [log routing](https://cloud.google.com/logging/docs/routing/overview).

---

## 7. Verify the perimeter

```bash
# 1. From an ALLOWLISTED source: management/app ports connect.
nc -vz <vm-or-lb-ip> 443                      # expect success

# 2. From a NON-allowlisted source: refused / times out.
nc -vz <vm-or-lb-ip> 22                        # expect fail (or use IAP only)

# 3. From a VM INSIDE the VPC (no external IP): Google APIs resolve privately and
#    the open internet is not reachable.
nslookup storage.googleapis.com                # -> 199.36.153.x (restricted VIP)
gcloud storage ls                              # succeeds over private access
curl -m 5 https://example.com                  # expect timeout (egress denied)

# 4. Cloud SQL has no public endpoint:
gcloud sql instances describe sql-perimeter \
  --format='value(ipAddresses[].type)'         # PRIVATE only, no PRIMARY/public

# 5. The console and APIs refuse a bound administrator outside the known
#    networks. From a non-allowlisted machine:
gcloud projects list                           # expect access denied by policy
```

---

## 8. Teardown

```bash
# Reverse order: SQL -> PSC endpoint -> service peering -> DNS -> route ->
# firewall -> subnet -> VPC. The network only deletes once nothing uses it.
gcloud sql instances delete sql-perimeter -q
gcloud compute forwarding-rules delete pscgoogleapis --global -q
gcloud compute addresses delete psc-google-apis --global -q
gcloud services vpc-peerings delete --service=servicenetworking.googleapis.com \
  --network=net-perimeter -q
gcloud compute addresses delete google-managed-services --global -q

gcloud dns record-sets delete "*.googleapis.com." --zone=zone-googleapis --type=CNAME
gcloud dns record-sets delete restricted.googleapis.com. --zone=zone-googleapis --type=A
gcloud dns managed-zones delete zone-googleapis
gcloud dns record-sets delete app.internal.perimeter. --zone=zone-internal --type=A
gcloud dns managed-zones delete zone-internal

gcloud compute routes delete route-restricted-apis -q
gcloud compute firewall-rules delete allow-allowlist-mgmt allow-internal \
  allow-egress-internal allow-egress-google-apis deny-all-ingress deny-all-egress -q
gcloud compute networks subnets delete snet-app --region=$REGION -q
gcloud compute networks delete net-perimeter -q
```

If the peering delete reports that producer services still use the connection,
wait and retry: Cloud SQL can hold it for a while after the instance is gone.
The VPC Service Controls perimeter, the access level and the organization
policies are not network resources and stay until you remove them.

Delete `perimeter-dns-logging` before deleting the network
(`gcloud dns policies delete perimeter-dns-logging`). Preserve the log bucket
until the evidence retention decision is approved; delete the sink first if
you stop collecting (`gcloud logging sinks delete perimeter-logs`). Removing
the sink does not remove retained logs or revert Data Access audit settings.
Terraform destroy removes its bucket and audit configuration: export evidence
and preserve any pre-existing audit settings before doing that. Do not delete
the built-in `_Required` or `_Default` buckets or disable the Logging API.

---

## Doing it by hand (Google Cloud console)

Everything in §1–§6 can be built in the **Google Cloud console**
(console.cloud.google.com). **Select your project** first (project picker, top
bar).

### A. VPC + subnet
1. **VPC network ▸ VPC networks ▸ Create VPC network**. Name `net-perimeter`.
   Subnet creation mode **Custom**. Add a subnet: Name `snet-app`, Region, IPv4
   `10.0.1.0/24`, **Private Google Access = On**. Leave the suggested firewall
   rules **unchecked**. Dynamic routing *Regional* → **Create**.

### B. Firewall (allowlist + default-deny)
2. **VPC network ▸ Firewall ▸ Create firewall rule** — *deny-all ingress*: Name
   `deny-all-ingress`, Network `net-perimeter`, Priority `65534`, Direction
   *Ingress*, Action **Deny**, Targets *All instances in the network*, Source
   IPv4 ranges `0.0.0.0/0`, Protocols/ports **Deny all** → **Create**. (Repeat
   with Direction *Egress* for `deny-all-egress` if desired.)
3. **Create firewall rule** — *allow from allowlist*: Name `allow-allowlist-mgmt`,
   Priority `1000`, Direction *Ingress*, Action **Allow**, Targets **Specified
   target tags** → tag `perimeter`, Source IPv4 ranges
   `203.0.113.0/24,198.51.100.7/32,192.0.2.10/32`, Protocols/ports **tcp**
   `22,3389,443` → **Create**. If you created `deny-all-egress`, also add
   `allow-egress-google-apis` (Egress, Allow, destination `199.36.153.4/30`, tcp
   `443`) and `allow-egress-internal` (Egress, Allow, destinations
   `10.0.0.0/16,10.10.0.0/16`, all protocols), or nothing private is reachable.
4. *(Org scale)* **VPC network ▸ Firewall policies** → create a hierarchical
   policy with the same allow rule and associate it to the org/folder — one
   shared allowlist object.

### C. VMs with no external IP
5. **Compute Engine ▸ VM instances ▸ Create**. Add **Network tag** `perimeter`.
   Under **Networking ▸ Network interfaces**: network `net-perimeter`, subnet
   `snet-app`, **External IPv4 address = None** → **Create**.
6. To reach a VM with no public IP, use **IAP**: ensure a firewall rule allows
   `35.235.240.0/20` on 22/3389 to the `perimeter` tag, grant your user the
   **IAP-secured Tunnel User** role, then use the instance's **SSH ▸ Open in
   browser window** (it tunnels through IAP).

### D. Private access to Google services
7. **VPC network ▸ Routes ▸ Create route**: Name `route-restricted-apis`, Network
   `net-perimeter`, Destination `199.36.153.4/30`, Next hop **Default internet
   gateway** → **Create**.
8. **Network services ▸ Cloud DNS ▸ Create zone**: *Private*, Zone name
   `googleapis`, DNS name `googleapis.com.`, Network `net-perimeter`. Add an
   **A** record set `restricted.googleapis.com.` → `199.36.153.4`…`.7`, and a
   **CNAME** `*.googleapis.com.` → `restricted.googleapis.com.`.
9. *(PSC endpoint)* **Network services ▸ Private Service Connect ▸ Endpoints ▸
   Connect endpoint** → Target **All Google APIs** (all-apis), endpoint name
   `pscgoogleapis` (lowercase letters and digits only), reserve an internal IP
   (e.g. `10.0.0.100`) in `net-perimeter` → **Add**.

### E. Private managed database (Cloud SQL)
10. **VPC network ▸ Private service connection / Private services access ▸
    Allocate IP range** → name `google-managed-services`, custom range
    `10.10.0.0/16`; then **Create connection** to
    `servicenetworking.googleapis.com`.
11. **SQL ▸ Create instance ▸ PostgreSQL**. Under **Connections**: tick **Private
    IP**, Network `net-perimeter`; **untick Public IP** → **Create**.

### F. Control-plane perimeter + org policy
12. **Security ▸ VPC Service Controls** → **Create perimeter** → add your project
    → restricted services (Cloud Storage, Cloud SQL Admin, Secret Manager).
    Create an **Access level** (Access Context Manager) admitting only your
    allowlist CIDRs, and require it on the perimeter's ingress policy.
13. **IAM & Admin ▸ Organization policies** → enforce `compute.vmExternalIpAccess`
    (deny), `sql.restrictPublicIp`, `storage.publicAccessPrevention`.
14. **Security ▸ Chrome Enterprise Premium** → in the section for securing the
    Google Cloud console and APIs choose **Manage access** → add your
    administrators' group and select the `known_ips` access level. Leave one
    administrators' group without a binding as the way back in.

### G. Verify in the console
15. **Compute Engine ▸ VM ▸ (instance) ▸ Details** → **External IP = None**.
16. **VPC network ▸ Firewall** → `allow-allowlist-mgmt` sources are your CIDRs;
    `deny-all-ingress` present.
17. **SQL ▸ (instance) ▸ Connections** → **Public IP** off, a Private IP assigned.
18. **Cloud DNS ▸ googleapis** → the A/CNAME records exist; **VPC Service
    Controls** shows the perimeter enforced.
19. Sign in as a bound administrator from a network outside the allowlist: the
    console refuses access.

---

### H. Logging in the console

1. **VPC network ▸ VPC networks ▸ net-perimeter ▸ snet-app ▸ Edit** → Flow logs
   on, 5-second aggregation, sampling **50%**, metadata included.
2. **VPC network ▸ Firewall ▸ each allow/deny rule ▸ Edit** → Logs on. For
   hierarchical/network firewall policies, enable logging on each relevant
   policy rule too. **Cloud DNS ▸ DNS policies** → enable query logging on the
   policy attached to `net-perimeter`.
3. **IAM & Admin ▸ Audit Logs** → Compute, Storage, Cloud SQL Admin, Secret
   Manager → enable **Admin Read**, **Data Read**, **Data Write**. Review any
   exempted principals.
4. **Logging ▸ Logs Storage ▸ Create log bucket** → `perimeter-logs`, this
   region, retention **30 days**. **Log Router ▸ Create sink** → use §6a's
   filter, destination this same-project bucket; no extra writer grant is needed.
5. Grant reader access on the bucket's `_AllLogs` view. **Logs Explorer** →
   select that view and verify fresh traffic, DNS and audit records. Confirm
   the VPC Service Controls perimeter includes Cloud Logging.

---

## Build it with Terraform

The same baseline as a Terraform module, in [`terraform/`](terraform/). The
allowlist is one variable, `allowlist`. It feeds the ingress firewall rule and,
when you supply an access policy, the access level that gates the APIs.

```bash
cd gcp/terraform
cp terraform.tfvars.example terraform.tfvars     # then put your real values in it
gcloud auth application-default login
terraform init
terraform plan                                    # read it before you apply
terraform apply
```

```hcl
# terraform.tfvars: the only place the known networks are defined
allowlist = [
  "203.0.113.0/24",  # HQ office
  "198.51.100.7/32", # Corp VPN egress
  "192.0.2.10/32",   # On-call admin
]
```

| Part of this guide                         | In the module                                                         |
| ------------------------------------------ | --------------------------------------------------------------------- |
| §1 VPC and subnet                          | Yes                                                                   |
| §2 Allowlist and firewall                  | Yes. Default-deny both ways, and one rule trusts the allowlist         |
| §2 Hierarchical firewall policy            | No. It is an organization-level object                                 |
| §3 Restricted VIP, Private Service Connect | Yes                                                                   |
| §3 Managed-service peering and Cloud SQL   | The peering always; the database is opt-in (`create_database`)         |
| §4 Access level and service perimeter      | Opt-in (`access_policy_id`). Apply from an allowlisted address         |
| §4 Console and API binding                 | Opt-in (`admin_group_id`). Read the lockout warning first              |
| §5 Private DNS for your own names          | Yes (`private_zone_dns_name`)                                          |
| §6 Organization policies                   | Opt-in (`enforce_org_policies`)                                        |
| §6a Logging                                | Enabled: VPC flow/firewall/DNS logs, Data Access audit settings, regional bucket and same-project sink |

**Files**

- [`versions.tf`](terraform/versions.tf): Terraform and provider versions
- [`variables.tf`](terraform/variables.tf): every input, starting with the allowlist
- [`main.tf`](terraform/main.tf): the network, firewall, private access and perimeter
- [`logging.tf`](terraform/logging.tf): audit configuration, DNS logging, regional log bucket and sink
- [`outputs.tf`](terraform/outputs.tf): IDs and addresses for your own workloads
- [`terraform.tfvars.example`](terraform/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5 and
> `hashicorp/google` 8.12.0; logging's mocked plan tests also pass. It has **not**
> been applied to a live project. Run `terraform validate`, read the plan and
> test delivery in a sandbox. State is local unless you add a backend.

Run `terraform test` with Terraform **1.7+** for
[`tests/logging.tftest.hcl`](terraform/tests/logging.tftest.hcl). Mocked plans
check logging defaults and invalid sampling/retention without creating cloud
resources. They do not prove live delivery or the deployed IAM policy.

---

## What it costs

| Component                                                    | List price                                             | About per month |
| ------------------------------------------------------------ | ------------------------------------------------------ | --------------- |
| VPC, subnet, firewall rules, routes, Private Google Access   | No charge                                              | $0              |
| Private Service Connect endpoint for Google APIs             | $0.01/hour, no data charge                             | $7.30           |
| Cloud DNS private zone, each                                 | $0.20/month + $0.40 per million queries                | $0.20           |
| HA VPN                                                       | $0.05 per tunnel-hour, two tunnels                     | $73             |
| VPC Service Controls                                         | No separate charge                                     | $0              |
| Cloud SQL                                                    | Per vCPU, per GB of memory and per GB of storage       | See the calculator |
| Cloud NAT, only if you add internet egress                   | $0.045/GiB plus an hourly charge per VM that uses it   | By usage        |
| Cloud Logging, Data Access and network logs                  | Chargeable log ingestion/storage/query features; retention and duplicate copies affect cost | By usage |

The fixed cost of this baseline is under $10 a month: the endpoint and the two
DNS zones, **before logging usage**. A VPN and the database are what add to it.

> List prices in US dollars for us-central1 (Iowa), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [Google Cloud pricing calculator](https://cloud.google.com/products/calculator) before you budget.

---

## If you get locked out

An allowlist with no bastion has one predictable failure. The address you
connect from changes (the office ISP renumbers, the VPN egress moves, someone
removes the wrong range) and the perimeter keeps out the people who run it.
Plan the way back in before you need it.

**Before it happens**

- Keep at least two independent ranges in the allowlist, such as the office and
  the VPN egress, so one changing does not strand you.
- Keep a route to your workloads that does not depend on the allowlist: **IAP TCP forwarding**, which is admitted by its own firewall rule and IAM role.
- Keep one identity outside the console and API restriction: an administrators' group that has no access binding. Give
  it strong MFA and alert on every use.
- Know how to see what changed and put it back: the audit log records every firewall change.

### You can reach the console, but not your workloads

Your address is no longer in the firewall rule's source ranges. Put it back:

```bash
ALLOWLIST="203.0.113.0/24,198.51.100.7/32,<your-current-ip>/32"
gcloud compute firewall-rules update allow-allowlist-mgmt --source-ranges="$ALLOWLIST"

# Who changed a firewall rule in the last week?
gcloud logging read 'resource.type="gce_firewall_rule" AND protoPayload.methodName:"firewalls"' \
  --freshness=7d \
  --format='table(timestamp, protoPayload.authenticationInfo.principalEmail, protoPayload.methodName)'
```

In the console: **VPC network ▸ Firewall ▸ allow-allowlist-mgmt ▸ Edit** and
correct the source IPv4 ranges.

### You need a shell on a VM right now

IAP TCP forwarding does not depend on the allowlist. It needs a rule that
admits Google's IAP range and the *IAP-secured Tunnel User* role:

```bash
# One time: let the IAP range reach SSH on the workloads
gcloud compute firewall-rules create allow-iap-ssh --network=net-perimeter \
  --direction=INGRESS --action=ALLOW --rules=tcp:22 \
  --source-ranges=35.235.240.0/20 --target-tags=perimeter --priority=1000

gcloud compute ssh <vm-name> --zone=<zone> --tunnel-through-iap
```

When a VM's own network or SSH configuration is what broke, use the serial
console: set the instance metadata `serial-port-enable=TRUE`, then run
`gcloud compute connect-to-serial-port <vm-name> --zone=<zone>`.

### The console and APIs refuse you too

The access level does not cover the address you are on.

1. Sign in as an administrator from the group that has **no binding**.
2. Correct the level's ranges, or remove the binding until it is right:

   ```bash
   # After editing /tmp/allowlist-level.yaml
   gcloud access-context-manager levels update known_ips \
     --basic-level-spec=/tmp/allowlist-level.yaml --policy=<ACCESS_POLICY_ID>

   gcloud access-context-manager cloud-bindings list --organization=<ORG_ID>
   gcloud access-context-manager cloud-bindings delete --binding=<BINDING_ID> \
     --organization=<ORG_ID>
   ```

If every administrator is bound and nobody can reach an allowed address, only
Google Cloud support can remove the binding. That is the whole reason for the
unbound group.

---

## Checklist

- [ ] Custom-mode VPC; subnet has **Private Google Access** enabled.
- [ ] Default-deny ingress **and** egress rules present at low priority.
- [ ] The known allowlist is one object (a `--source-ranges` list / hierarchical FW policy); **no** ingress allow uses `0.0.0.0/0`.
- [ ] VMs created with **no external IP**; admin access via IAP or Cloud VPN/Interconnect.
- [ ] Google APIs reached via restricted VIP + private DNS and/or a PSC endpoint.
- [ ] Cloud SQL (and peers) created with `--no-assign-ip` over Private Service Access.
- [ ] A **VPC Service Controls** perimeter wraps the services, gated by an access level built from the same known IPs.
- [ ] The same access level is bound to the administrators' group for the console and APIs, with one admin group left unbound as the way back in.
- [ ] The way back in is tested: a second allowlisted range, IAP TCP forwarding, and the unbound administrators' group.
- [ ] Org Policy forbids external IPs and public SQL / bucket access.
- [ ] VPC flow, firewall, DNS and Data Access logs reach the regional bucket; sampling, retention and reader IAM are reviewed.
- [ ] Cloud Logging is included in the service perimeter; built-in audit retention and existing IAM/audit settings are preserved.
- [ ] Verification §7 passes from both an allowlisted and a non-allowlisted source.

---

## Trademarks

"Google Cloud" and the Google Cloud logo are trademarks of Google LLC. The badge
in this document is a simplified, stylized representation used only to identify
the platform this guide targets — it is **not** an official Google asset. For
official brand assets and the conditions for their use, see Google's brand and
trademark guidelines.
