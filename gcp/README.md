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
      ubuntu["Secure Ubuntu 24.04<br/>No external IP; OS Login; Ops Agent"]
    end
    psc["Private Service Connect<br/>Google APIs"]
    psa["Private Service Access<br/>Private peering"]
    dns["Cloud DNS private zone"]
    app --> psc
    app --> psa
    app -.-> pga
    ubuntu --> psc
  end
  allow -->|Firewall ingress| app
  allow -->|Firewall ingress| ubuntu
  psc -->|Logs| logs["Cloud Logging<br/>Bucket perimeter-logs: Ubuntu, flow, firewall, audit"]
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

> **Will this network ever connect to another cloud?** Two networks with the
> same range cannot be connected, and every baseline in this repository is
> written with the same one. Decide before you build, because a deployed
> network cannot simply be renumbered: on the site, enter a different
> **Network range** under **Your values** and every command, Terraform example
> and diagram in this guide moves to it. With Terraform, set `internal_range`, `subnet_cidr` and
> `psc_address`. The
> [peering guides](../peering/aws-gcp.md) are written for AWS at 10.0.0.0/16,
> Azure at 10.20.0.0/16 and Google Cloud at 10.40.0.0/16; avoid
> `10.1.0.0/16`, which the public-edge guides use, and
> `10.10.0.0/16`, which this guide reserves for managed services.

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

`ALLOWLIST` holds **one range or more**, comma-separated with no spaces. To
**add** a network, append `,<cidr>`; to **remove** one, delete it from the
string. Then push the new set to every rule that uses it:

```bash
ALLOWLIST="203.0.113.0/24,198.51.100.7/32,203.0.113.64/26"   # e.g. one added, one removed
gcloud compute firewall-rules update allow-allowlist-mgmt --source-ranges="$ALLOWLIST"
```

Also refresh the copies held by value: the access level in §4 and the Ubuntu
host firewall in §6b (`ufw allow` / `ufw delete allow`). With Terraform,
editing the one variable updates all of them.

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
does not install a VM/application logging agent (§6b does). See
[VPC Flow Logs](https://cloud.google.com/vpc/docs/flow-logs),
[Data Access audit configuration](https://cloud.google.com/logging/docs/audit/configure-data-access)
and [log routing](https://cloud.google.com/logging/docs/routing/overview).

---

## 6b. A secure Ubuntu workload that ships its logs

A workload to prove the design end to end: an **Ubuntu 24.04 LTS** VM in
`snet-app` with **no external IP**, signed in through **OS Login** rather than
SSH keys in metadata. The **Ops Agent** sends its logs to the `perimeter-logs`
bucket through the restricted VIP. The Terraform module builds it by default
(`create_ubuntu`).

What makes it secure:

| Layer    | Setting                                                                          |
| -------- | -------------------------------------------------------------------------------- |
| Network  | Tag `perimeter`, so §2's rules apply; no external IP; egress only to Google      |
| VM       | **Shielded VM**: Secure Boot, vTPM and integrity monitoring; serial port off     |
| Access   | OS Login (IAM decides who logs in), project-wide SSH keys blocked                |
| Identity | A dedicated service account with **Logs Writer** and **Monitoring Metric Writer** only, never the Compute Engine default account |
| SSH      | Passwords, keyboard-interactive, root login, agent/TCP/X11 forwarding all off    |
| Kernel   | Reverse-path filtering, no redirects or source routing, martians logged, `kptr`/`dmesg`/ptrace/BPF restricted |
| Host     | `ufw` denies inbound except the allowlist on the allowed ports, so the host repeats the firewall |

**One extra private path.** The Ops Agent's package repository,
`packages.cloud.google.com`, is served by `private.googleapis.com`
(`199.36.153.8/30`), not by the restricted VIP. Route and allow that range, and
resolve **only that one name** to it; every other Google API stays on the
restricted VIP. The startup steps install the agent from Google's repository
alone, because the Ubuntu mirrors are unreachable and a plain `apt-get update`
would fail.

```bash
gcloud compute routes create route-private-apis --network=net-perimeter \
  --destination-range=199.36.153.8/30 --next-hop-gateway=default-internet-gateway
gcloud compute firewall-rules create allow-egress-agent-repo \
  --network=net-perimeter --direction=EGRESS --action=ALLOW \
  --rules=tcp:443 --destination-ranges=199.36.153.8/30 \
  --target-tags=perimeter --priority=1000 --enable-logging
gcloud dns managed-zones create zone-packages-cloud-google --visibility=private \
  --dns-name=packages.cloud.google.com. --networks=net-perimeter \
  --description="Ops Agent repository through private.googleapis.com"
gcloud dns record-sets create packages.cloud.google.com. --zone=zone-packages-cloud-google \
  --type=A --ttl=300 --rrdatas=199.36.153.8,199.36.153.9,199.36.153.10,199.36.153.11

SA="perimeter-ubuntu@$PROJECT.iam.gserviceaccount.com"
gcloud iam service-accounts create perimeter-ubuntu \
  --display-name="Secure Ubuntu VM (logs and metrics only)"
for ROLE in roles/logging.logWriter roles/monitoring.metricWriter; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" \
    --role="$ROLE" --condition=None
done

cat > ubuntu-cloud-init.yaml <<'EOF'
#cloud-config
ssh_pwauth: false
disable_root: true
write_files:
  - path: /etc/ssh/sshd_config.d/60-perimeter.conf
    permissions: "0600"
    content: |
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      PermitRootLogin no
      PermitEmptyPasswords no
      X11Forwarding no
      AllowAgentForwarding no
      AllowTcpForwarding no
      MaxAuthTries 3
      LoginGraceTime 30
  - path: /etc/sysctl.d/60-perimeter.conf
    content: |
      net.ipv4.conf.all.rp_filter = 1
      net.ipv4.conf.all.accept_redirects = 0
      net.ipv6.conf.all.accept_redirects = 0
      net.ipv4.conf.all.send_redirects = 0
      net.ipv4.conf.all.accept_source_route = 0
      net.ipv4.conf.all.log_martians = 1
      net.ipv4.tcp_syncookies = 1
      kernel.kptr_restrict = 2
      kernel.dmesg_restrict = 1
      kernel.yama.ptrace_scope = 1
      kernel.unprivileged_bpf_disabled = 1
      fs.suid_dumpable = 0
  - path: /etc/perimeter/ops-agent.yaml
    content: |
      logging:
        receivers:
          ubuntu_security:
            type: files
            include_paths: [/var/log/auth.log, /var/log/kern.log, /var/log/ufw.log,
              /var/log/cloud-init-output.log, /var/log/unattended-upgrades/unattended-upgrades.log]
        service:
          pipelines:
            ubuntu_security:
              receivers: [ubuntu_security]
runcmd:
  - sysctl --system
  - systemctl try-restart ssh
  - ufw default deny incoming
  - ufw logging low
  # One line per known network and port; keep these in step with the allowlist.
  - ufw allow proto tcp from 203.0.113.0/24 to any port 22
  - ufw allow proto tcp from 198.51.100.7/32 to any port 22
  - ufw allow proto tcp from 192.0.2.10/32 to any port 22
  - ufw --force enable
  - install -d -m 0755 /etc/apt/keyrings
  - curl -fsSL --retry 10 -o /etc/apt/keyrings/google-cloud-ops-agent.asc https://packages.cloud.google.com/apt/doc/apt-key.gpg
  - . /etc/os-release && echo "deb [signed-by=/etc/apt/keyrings/google-cloud-ops-agent.asc] https://packages.cloud.google.com/apt google-cloud-ops-agent-$VERSION_CODENAME-all main" > /etc/apt/sources.list.d/google-cloud-ops-agent.list
  - apt-get update -o Dir::Etc::sourcelist=sources.list.d/google-cloud-ops-agent.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0
  - DEBIAN_FRONTEND=noninteractive apt-get install -y google-cloud-ops-agent
  - install -m 0644 /etc/perimeter/ops-agent.yaml /etc/google-cloud-ops-agent/config.yaml
  - systemctl restart google-cloud-ops-agent
EOF

gcloud compute instances create vm-perimeter-ubuntu --zone="$REGION-a" \
  --machine-type=e2-small --subnet=snet-app --no-address --tags=perimeter \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-size=20GB --boot-disk-type=pd-balanced \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --service-account="$SA" --scopes=cloud-platform \
  --metadata=enable-oslogin=TRUE,block-project-ssh-keys=TRUE,serial-port-enable=FALSE \
  --metadata-from-file=user-data=ubuntu-cloud-init.yaml

# Route the VM's logs to the dedicated bucket as well.
gcloud logging sinks update perimeter-logs \
  --log-filter="$LOG_FILTER OR log_id(\"syslog\") OR log_id(\"ubuntu_security\")"
```

The built-in Ops Agent pipeline already sends `/var/log/syslog` as log
`syslog`; the `ubuntu_security` receiver adds the files rsyslog keeps out of it:
`auth.log` (SSH and sudo), `kern.log`, `ufw.log` (host-firewall drops),
`cloud-init-output.log` and the unattended-upgrades log. Check it is hardened
and logging (allow a few minutes for cloud-init):

```bash
gcloud compute instances describe vm-perimeter-ubuntu --zone="$REGION-a" \
  --format='value(shieldedInstanceConfig, networkInterfaces[0].accessConfigs)'  # secure boot on, no access config
gcloud compute ssh vm-perimeter-ubuntu --zone="$REGION-a" --internal-ip   # from an allowlisted network
#   sudo sshd -T | grep -E 'passwordauth|permitrootlogin'  -> no / no
#   sudo ufw status verbose                                -> deny (incoming)
#   systemctl is-active google-cloud-ops-agent             -> active
gcloud logging read 'log_id("ubuntu_security") OR log_id("syslog")' --project="$PROJECT" \
  --bucket=perimeter-logs --location="$REGION" --view=_AllLogs --freshness=1h --limit=10
```

> **Patching with no internet.** The VM cannot reach the Ubuntu mirrors, so
> `unattended-upgrades` and `apt` have nothing to fetch. Either **recreate** the
> VM from the latest `ubuntu-2404-lts-amd64` image on a schedule (with
> Terraform, `terraform apply -replace='google_compute_instance.ubuntu[0]'`), or
> give the VPC a private mirror (Artifact Registry remote repositories can proxy
> the Ubuntu archive over the private path) and point apt at it. Packages such
> as `auditd` and `fail2ban` need the same mirror. **OS patch management** in VM
> Manager can schedule the updates once a mirror exists.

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
# Reverse order: VM -> SQL -> PSC endpoint -> service peering -> DNS -> route ->
# firewall -> subnet -> VPC. The network only deletes once nothing uses it.
gcloud compute instances delete vm-perimeter-ubuntu --zone="$REGION-a" -q
gcloud iam service-accounts delete "perimeter-ubuntu@$PROJECT.iam.gserviceaccount.com" -q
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
gcloud dns record-sets delete packages.cloud.google.com. --zone=zone-packages-cloud-google --type=A
gcloud dns managed-zones delete zone-packages-cloud-google

gcloud compute routes delete route-restricted-apis route-private-apis -q
gcloud compute firewall-rules delete allow-allowlist-mgmt allow-internal \
  allow-egress-internal allow-egress-google-apis allow-egress-agent-repo \
  deny-all-ingress deny-all-egress -q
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

### I. The secure Ubuntu VM in the console

1. **VPC network ▸ Routes ▸ Create route** → `route-private-apis`, destination
   `199.36.153.8/30`, next hop **Default internet gateway**. **Firewall ▸ Create
   rule** → `allow-egress-agent-repo`, Egress, Allow, target tag `perimeter`,
   destination `199.36.153.8/30`, tcp `443`, logs on.
2. **Cloud DNS ▸ Create zone** → Private, `zone-packages-cloud-google`, DNS name
   `packages.cloud.google.com.`, network `net-perimeter`; add an **A** record at
   the zone apex → `199.36.153.8`…`.11`.
3. **IAM & Admin ▸ Service accounts ▸ Create** → `perimeter-ubuntu` with roles
   **Logs Writer** and **Monitoring Metric Writer** only.
4. **Compute Engine ▸ VM instances ▸ Create** → `vm-perimeter-ubuntu`, `e2-small`;
   **Boot disk ▸ Change** → **Ubuntu 24.04 LTS** (x86/64). **Security**: turn on
   **Secure Boot**, **vTPM** and **Integrity monitoring**; service account
   `perimeter-ubuntu`, access scope *Allow full access* (the roles are the
   limit). **Networking**: tag `perimeter`, subnet `snet-app`, **External IPv4
   address = None**. **Advanced ▸ Metadata**: `enable-oslogin` = `TRUE`,
   `block-project-ssh-keys` = `TRUE`, `user-data` = the
   `ubuntu-cloud-init.yaml` from §6b with your ranges → **Create**.
5. **Log Router ▸ perimeter-logs ▸ Edit** → append
   `OR log_id("syslog") OR log_id("ubuntu_security")` to the filter. After a
   few minutes, **Logs Explorer** on the bucket's `_AllLogs` view shows the VM's
   `ubuntu_security` entries.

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

The list takes **one network or more**. To admit a network, add a line; to
remove one, delete its line; then `terraform plan` and `terraform apply`. The
firewall rule, the access level and the Ubuntu host firewall all change
together. An empty list or a `/0` entry is refused at plan time.

| Part of this guide                         | In the module                                                         |
| ------------------------------------------ | --------------------------------------------------------------------- |
| §1 VPC and subnet                          | Yes                                                                   |
| §2 Allowlist and firewall                  | Yes. Default-deny both ways, and one rule trusts the allowlist         |
| §2 Hierarchical firewall policy            | No. It is an organization-level object                                 |
| §2 Firewall policy evaluation order        | `firewall_policy_enforcement_order`. Change it only for the [public-edge module](public-edge.md#build-it-with-terraform) |
| §3 Restricted VIP, Private Service Connect | Yes                                                                   |
| §3 Managed-service peering and Cloud SQL   | The peering always; the database is opt-in (`create_database`)         |
| §4 Access level and service perimeter      | Opt-in (`access_policy_id`). Apply from an allowlisted address         |
| §4 Console and API binding                 | Opt-in (`admin_group_id`). Read the lockout warning first              |
| §5 Private DNS for your own names          | Yes (`private_zone_dns_name`)                                          |
| §6 Organization policies                   | Opt-in (`enforce_org_policies`)                                        |
| §6a Logging                                | Enabled: VPC flow/firewall/DNS logs, Data Access audit settings, regional bucket and same-project sink |
| §6b Secure Ubuntu                          | On by default (`create_ubuntu`): Shielded VM, OS Login, Ops Agent over private paths |

**Files**

- [`versions.tf`](terraform/versions.tf): Terraform and provider versions
- [`variables.tf`](terraform/variables.tf): every input, starting with the allowlist
- [`main.tf`](terraform/main.tf): the network, firewall, private access and perimeter
- [`logging.tf`](terraform/logging.tf): audit configuration, DNS logging, regional log bucket and sink
- [`ubuntu.tf`](terraform/ubuntu.tf): the secure Ubuntu VM, its service account, cloud-init hardening and the agent repository path
- [`outputs.tf`](terraform/outputs.tf): IDs and addresses for your own workloads
- [`terraform.tfvars.example`](terraform/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5 and
> `hashicorp/google` 8.12.0; logging's mocked plan tests also pass. It has **not**
> been applied to a live project. Run `terraform validate`, read the plan and
> test delivery in a sandbox. State is local unless you add a backend.

Run `terraform test` with Terraform **1.7+** for
[`tests/logging.tftest.hcl`](terraform/tests/logging.tftest.hcl). Mocked plans
check logging defaults, invalid sampling/retention, the Ubuntu VM's hardening
and log routing, and a one-network allowlist without creating cloud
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
| Cloud SQL for PostgreSQL, Enterprise edition, one zone       | $0.0413 per vCPU-hour + $0.007 per GiB-hour of memory + $0.17 per GiB-month of SSD. High availability doubles all three | $51.01 for 1 vCPU, 3.75 GiB and 10 GiB of SSD |
| Cloud NAT, only if you add internet egress                   | $0.0014/hour per VM that uses it (a flat $0.044/hour above 32 VMs) + $0.005/hour per external IP + $0.045/GiB | $4.67 with one VM, before traffic |
| Cloud Logging, Data Access logs                              | $0.50/GiB after the first 50 GiB per project each month, 30 days of storage included; $0.01/GiB-month to keep them longer | By usage |
| Network logs: VPC flow, firewall and NAT                     | $0.25/GiB stored, with no free allotment. Flow logs also cost $0.25/GiB to generate (first 10 TiB a month). Duplicate copies are charged again | By usage |
| Secure Ubuntu VM (§6b), `e2-small` + 20 GB pd-balanced       | About $0.0168/hour + $0.10 per GB-month                | $14.23          |

The fixed cost of this baseline is under $10 a month: the endpoint and the
DNS zones, **before logging usage**. The Ubuntu VM adds about $14 (set
`create_ubuntu = false` to leave it out). An HA VPN adds $73, and the small
Cloud SQL instance in the table about $51, or $102 with high availability.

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
- [ ] The Ubuntu VM has no external IP, Shielded VM and OS Login, runs as a logs-only service account, and its `ubuntu_security` and `syslog` entries reach the bucket.
- [ ] Cloud Logging is included in the service perimeter; built-in audit retention and existing IAM/audit settings are preserved.
- [ ] Verification §7 passes from both an allowlisted and a non-allowlisted source.

---

## Trademarks

"Google Cloud" and the Google Cloud logo are trademarks of Google LLC. The badge
in this document is a simplified, stylized representation used only to identify
the platform this guide targets — it is **not** an official Google asset. For
official brand assets and the conditions for their use, see Google's brand and
trademark guidelines.
