<img src="logo.svg" alt="Microsoft Azure" height="52">

# Azure — Public Edge (Web Gateway + WAF + Firewall)

This guide **extends the [Private baseline](README.md)**. The baseline keeps every
asset private and admits only a known IP allowlist. To serve the *public*
internet — optionally behind a login — this adds a **hub (edge) VNet** in front of
the private app VNet:

- A **web gateway** — **Application Gateway v2** — is the regional L7 entry point,
  with routing, TLS, and an **integrated WAF**.
- A **WAF + CDN** at the global edge — **Azure Front Door (Premium)** with a **WAF
  policy** — terminates TLS worldwide, caches, and can reach the backend over
  **Private Link** so the origin has no public IP.
- A **firewall** — **Azure Firewall (Premium)** in the hub — inspects and controls
  egress (FQDN rules, IDPS).
- The **app stays private** in the app VNet with **public network access
  disabled**; only the gateway/Front Door can reach it.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (Azure portal)](#doing-it-by-hand-azure-portal).
>
> **Prefer infrastructure as code?** The same build is a Terraform module: see
> [Build it with Terraform](#build-it-with-terraform).

---

## Reference architecture

```mermaid
flowchart TB
  users["Public users"] -->|HTTPS| front["Azure Front Door Premium<br/>CDN, TLS and WAF policy"]
  subgraph hub["Hub / edge VNet: 10.1.0.0/16"]
    gateway["Application Gateway v2<br/>Regional WAF"]
    firewall["Azure Firewall Premium<br/>FQDN egress rules and IDPS"]
  end
  subgraph private["Private baseline VNet: 10.0.0.0/16"]
    subgraph appnet["snet-app: 10.0.1.0/24"]
      app["App Service / Container Apps / AKS<br/>Public access disabled"]
      ubuntu["Secure Ubuntu 24.04<br/>SSH key only; Azure Monitor Agent"]
    end
    subgraph penet["snet-pe: 10.0.2.0/24"]
      endpoints["Private Endpoints and DNS<br/>Including Azure Monitor (AMPLS)"]
      services["SQL, Storage, Key Vault<br/>Public access disabled"]
    end
    app --> endpoints
    ubuntu -->|Agent logs| endpoints
    endpoints --> services
  end
  front -->|Public origin alternative| gateway
  gateway -->|VNet peering / Private Link| app
  front -->|Private Link origin alternative| app
  app -->|Egress| firewall
  firewall --> internet["Internet"]
  known["Known networks: HQ, VPN, admins"] --> admin["Azure IP Group<br/>Baseline allowlist"]
  admin -->|Admin access| app
  endpoints -->|Logs| logs["Log Analytics<br/>Ubuntu syslog, activity and flow logs"]
```

<details>
<summary>Text version of the diagram</summary>

```
  Public users
      │  HTTPS
      ▼
 ┌──────────────────────────────┐
 │ Azure Front Door (Premium)   │  ◀── WAF policy (Default Rule Set + bot + rate limit)
 │ global TLS + CDN             │
 └───────────────┬──────────────┘
                 │  Private Link origin (no public IP) OR public to App Gateway
                 ▼
 ┌──────────────────────────── Hub / Edge VNet  10.1.0.0/16 ─────────────────────────┐
 │  AppGatewaySubnet 10.1.0.0/24   [ Application Gateway v2 + WAF_v2 ]                 │
 │  AzureFirewallSubnet 10.1.1.0/26 [ Azure Firewall (Premium, IDPS) ] → egress        │
 └───────────────────────────────┬──────────────────────────────────────────────────┘
                                 │  VNet peering
                                 ▼
 ┌──────────────────────── Private App VNet  10.0.0.0/16  (baseline) ─────────────────┐
 │  [ App Service / Container Apps / AKS ]  public access Disabled, VNet-integrated     │
 │  Private Endpoints → SQL / Storage / Key Vault   ·   admin via IP allowlist          │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder       | Example          | Meaning                                  |
| ----------------- | ---------------- | ---------------------------------------- |
| `LOCATION`        | `eastus`         | Target region                            |
| `RG`              | `rg-perimeter`   | Resource group (baseline)                |
| `10.1.0.0/16`     | —                | Hub/edge VNet CIDR (no overlap)          |
| `app.example.com` | —                | Public hostname                          |

```bash
LOCATION=eastus; RG=rg-perimeter
```

> The commands are written for **Azure CLI 2.85 or later**. `az afd` now comes
> from the `cdn` extension, `az network front-door` from `front-door` and
> `az network firewall` from `azure-firewall`; the CLI offers to install each
> one the first time you use it. Older CLI versions spell a few `az afd`
> options differently.

---

## 1. Create the hub/edge VNet

A separate VNet holds everything that faces the internet: a subnet for the
Application Gateway and one for Azure Firewall. Both subnet names and the
firewall subnet's minimum size (`/26`) are fixed by Azure.

```bash
az network vnet create -g $RG -n vnet-edge --address-prefixes 10.1.0.0/16 \
  --subnet-name AppGatewaySubnet --subnet-prefixes 10.1.0.0/24
az network vnet subnet create -g $RG --vnet-name vnet-edge \
  -n AzureFirewallSubnet --address-prefixes 10.1.1.0/26
```

Peer it to the baseline app VNet (both directions):

```bash
az network vnet peering create -g $RG -n edge-to-app --vnet-name vnet-edge \
  --remote-vnet vnet-perimeter --allow-vnet-access
az network vnet peering create -g $RG -n app-to-edge --vnet-name vnet-perimeter \
  --remote-vnet vnet-edge --allow-vnet-access
```

> For more than one spoke, or shared inspection, make this hub the centre of a
> **hub-and-spoke** layout (or use **Virtual WAN**) and route every spoke
> through the firewall. Peering is the simplest correct choice for one hub and
> one app VNet. Peered VNets must not overlap, so `10.1.0.0/16` stays clear of
> the baseline's range.

---

## 2. The web gateway (Application Gateway v2 + WAF)

```bash
az network public-ip create -g $RG -n pip-agw --sku Standard --allocation-method Static

# WAF policy with the managed Default Rule Set in Prevention mode
az network application-gateway waf-policy create -g $RG -n waf-agw
az network application-gateway waf-policy managed-rule rule-set add -g $RG \
  --policy-name waf-agw --type OWASP --version 3.2
az network application-gateway waf-policy policy-setting update -g $RG \
  --policy-name waf-agw --state Enabled --mode Prevention

az network application-gateway create -g $RG -n agw-perimeter -l $LOCATION \
  --sku WAF_v2 --public-ip-address pip-agw --vnet-name vnet-edge --subnet AppGatewaySubnet \
  --waf-policy waf-agw --priority 100 \
  --servers <app-private-fqdn-or-ip> \
  --http-settings-protocol Https --frontend-port 443 \
  --cert-file app.pfx --cert-password '<pfx-pw>'
```

The backend pool is the **private** app (its private endpoint FQDN or private IP
over peering). The app itself has **no public IP**.

In the **baseline VNet**, let the gateway subnet reach the app on 443 and
nothing else. The baseline's `deny-all-inbound` rule already refuses every
other source:

```bash
az network nsg rule create -g $RG --nsg-name nsg-app -n allow-appgw-https \
  --priority 130 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.1.0.0/24 --destination-port-ranges 443
```

Start a new managed rule set in **Detection** mode (`--mode Detection`), watch
`AGWFirewallLogs` for false positives, then switch to Prevention. The command
above goes straight to Prevention, which suits an app you have already tested.

---

## 3. WAF + CDN at the global edge (Azure Front Door Premium)

Front Door Premium adds a global WAF, TLS, caching — and can reach the origin
over **Private Link**, so the backend never needs a public endpoint.

```bash
az afd profile create -g $RG --profile-name afd-perimeter --sku Premium_AzureFrontDoor

# WAF policy (managed DRS + bot protection + rate limit) associated to the endpoint
az network front-door waf-policy create -g $RG -n wafAfd --sku Premium_AzureFrontDoor --mode Prevention
az network front-door waf-policy managed-rules add -g $RG --policy-name wafAfd \
  --type Microsoft_DefaultRuleSet --version 2.1 --action Block
az network front-door waf-policy managed-rules add -g $RG --policy-name wafAfd \
  --type Microsoft_BotManagerRuleSet --version 1.0
# Rate limit: block a client that sends more than 1,000 requests in a minute
az network front-door waf-policy rule create -g $RG --policy-name wafAfd --name RateLimit \
  --rule-type RateLimitRule --rate-limit-duration 1 --rate-limit-threshold 1000 \
  --action Block --priority 100 \
  --match-variable RequestUri --operator Contains --values /

az afd endpoint create -g $RG --profile-name afd-perimeter --endpoint-name app
# Origin group + origin = the App Gateway public IP, or an App Service via Private Link:
az afd origin-group create -g $RG --profile-name afd-perimeter --origin-group-name og --probe-path /healthz --probe-protocol Https
az afd origin create -g $RG --profile-name afd-perimeter --origin-group-name og --origin-name app \
  --host-name <origin-host> --https-port 443 --priority 1 --weight 1 \
  --enable-private-link true --private-link-location $LOCATION \
  --private-link-resource <app-resource-id> --private-link-sub-resource sites
```

Approve the Private Link request that Front Door just made on the app. Until
it is approved, the origin stays unreachable:

```bash
PEC_ID=$(az network private-endpoint-connection list -g $RG --name <app-name> \
  --type Microsoft.Web/sites \
  --query "[?properties.privateLinkServiceConnectionState.status=='Pending'].id | [0]" -o tsv)
az network private-endpoint-connection approve --id "$PEC_ID" --description "Front Door origin"
```

Then add the custom domain with a managed certificate, a route that sends it to
the origin group over HTTPS only, and a security policy that puts the WAF in
front of both the custom domain and the default endpoint:

```bash
az afd custom-domain create -g $RG --profile-name afd-perimeter --custom-domain-name app \
  --host-name app.example.com --certificate-type ManagedCertificate --minimum-tls-version TLS12
CD_ID=$(az afd custom-domain show -g $RG --profile-name afd-perimeter \
  --custom-domain-name app --query id -o tsv)
EP_ID=$(az afd endpoint show -g $RG --profile-name afd-perimeter \
  --endpoint-name app --query id -o tsv)
WAF_ID=$(az network front-door waf-policy show -g $RG -n wafAfd --query id -o tsv)

az afd route create -g $RG --profile-name afd-perimeter --endpoint-name app \
  --route-name default --origin-group og --patterns-to-match "[/*]" \
  --supported-protocols "[Http,Https]" --https-redirect Enabled \
  --forwarding-protocol HttpsOnly --link-to-default-domain Enabled \
  --formatted-custom-domains "[{id:$CD_ID}]"

az afd security-policy create -g $RG --profile-name afd-perimeter \
  --security-policy-name waf \
  --web-application-firewall "{waf-policy:{id:$WAF_ID},associations:[{domains:[{id:$EP_ID},{id:$CD_ID}],patterns-to-match:[/*]}]}"
```

Front Door validates the domain with a `_dnsauth.app` TXT record: read its
value with `az afd custom-domain show ... --query validationProperties`, create
the record, then point a CNAME for `app.example.com` at the endpoint's host
name (`az afd endpoint show ... --query hostName`). The managed certificate is
issued once validation succeeds.

---

## 4. The firewall (Azure Firewall in the hub)

Azure Firewall Premium takes its rules from a **firewall policy**: that is
where the FQDN allowlist, threat intelligence and intrusion prevention (IDPS)
live. Create the policy first, then the firewall, then attach one to the other.

```bash
# 1) The policy: deny known-bad traffic, and allow egress only to approved FQDNs
az network firewall policy create -g $RG -n fwpol-edge -l $LOCATION --sku Premium \
  --threat-intel-mode Deny --idps-mode Deny
az network firewall policy rule-collection-group create -g $RG \
  --policy-name fwpol-edge -n egress --priority 200
az network firewall policy rule-collection-group collection add-filter-collection -g $RG \
  --policy-name fwpol-edge --rule-collection-group-name egress \
  --name egress-allow --collection-priority 200 --action Allow \
  --rule-name approved --rule-type ApplicationRule --source-addresses 10.0.0.0/16 \
  --protocols Https=443 --target-fqdns api.stripe.com '*.blob.core.windows.net'

# 2) The firewall, in AzureFirewallSubnet, with that policy
az network public-ip create -g $RG -n pip-fw --sku Standard --allocation-method Static
az network firewall create -g $RG -n fw-edge -l $LOCATION --sku AZFW_VNet --tier Premium
az network firewall ip-config create -g $RG --firewall-name fw-edge --name fwconfig \
  --public-ip-address pip-fw --vnet-name vnet-edge
az network firewall update -g $RG -n fw-edge \
  --firewall-policy "$(az network firewall policy show -g $RG -n fwpol-edge --query id -o tsv)"

# 3) Send the app subnet's internet-bound traffic through it
FW_IP=$(az network firewall show -g $RG -n fw-edge \
  --query "ipConfigurations[0].privateIPAddress" -o tsv)
az network route-table create -g $RG -n rt-app-egress -l $LOCATION
az network route-table route create -g $RG --route-table-name rt-app-egress \
  -n default-to-firewall --address-prefix 0.0.0.0/0 \
  --next-hop-type VirtualAppliance --next-hop-ip-address $FW_IP
az network vnet subnet update -g $RG --vnet-name vnet-perimeter -n snet-app \
  --route-table rt-app-egress
```

Anything the policy does not allow is denied, so the app can call the listed
FQDNs and nothing else. The route table leaves gateway route propagation on:
if the baseline reaches you over a VPN or ExpressRoute, those more specific
routes still win, and only internet-bound traffic turns towards the firewall.

> Simpler alternatives: **Azure Firewall Standard** keeps the FQDN allowlist
> without IDPS and TLS inspection, for about $365 a month less. If you need no
> L7 egress control at all, skip the firewall and leave the baseline as it is:
> its workloads have no outbound internet access to begin with.

---

## 5. Lock the origin to Front Door

This applies when Front Door reaches the app **through the Application
Gateway**. (With a Private Link origin, the app has no public address to lock.)
The gateway has a public IP, so make sure it honours only requests that came
through *your* Front Door profile, in two ways:

1. **Service tag**: an NSG on the gateway subnet admits 443 only from
   `AzureFrontDoor.Backend`, so only Front Door's addresses can connect.
   Application Gateway v2 also needs its management ports open to
   `GatewayManager`, and probes from `AzureLoadBalancer`.
2. **Front Door ID header**: that service tag covers every Front Door
   customer, so a WAF custom rule also blocks any request whose
   `X-Azure-FDID` header is not your profile's ID.

```bash
az network nsg create -g $RG -n nsg-agw -l $LOCATION
az network nsg rule create -g $RG --nsg-name nsg-agw -n allow-frontdoor-https \
  --priority 100 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes AzureFrontDoor.Backend --destination-port-ranges 443
az network nsg rule create -g $RG --nsg-name nsg-agw -n allow-gateway-manager \
  --priority 110 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes GatewayManager --destination-port-ranges 65200-65535
az network nsg rule create -g $RG --nsg-name nsg-agw -n allow-azure-lb \
  --priority 120 --direction Inbound --access Allow --protocol '*' \
  --source-address-prefixes AzureLoadBalancer --destination-port-ranges '*'
az network nsg rule create -g $RG --nsg-name nsg-agw -n deny-all-inbound \
  --priority 4096 --direction Inbound --access Deny --protocol '*' \
  --source-address-prefixes '*' --destination-port-ranges '*'
az network vnet subnet update -g $RG --vnet-name vnet-edge -n AppGatewaySubnet \
  --network-security-group nsg-agw

FDID=$(az afd profile show -g $RG --profile-name afd-perimeter --query frontDoorId -o tsv)
az network application-gateway waf-policy custom-rule create -g $RG \
  --policy-name waf-agw -n RequireFrontDoorId --priority 5 --rule-type MatchRule --action Block
az network application-gateway waf-policy custom-rule match-condition add -g $RG \
  --policy-name waf-agw -n RequireFrontDoorId \
  --match-variables RequestHeaders.X-Azure-FDID --operator Equal --values "$FDID" --negate true
```

Do not block outbound internet access on the gateway subnet: Application
Gateway v2 needs it for its own management traffic.

---

## Recommended pattern for hosting a public app

The lowest-ops, most locked-down Azure stack:

```
DNS  →  Azure Front Door Premium (+ WAF)  —Private Link→  App Service / Container Apps (private)
                                                          →  Azure SQL / Storage (private endpoints)
```

- **Compute: Azure App Service** (or **Container Apps**, or **AKS**) with **public
  network access = Disabled** and **VNet integration**, reached by Front Door over
  **Private Link**. No public IP on the app at all.
- **Front Door Premium** is the single global entry point: WAF, TLS, CDN, DDoS,
  and private origins — you often don't even need Application Gateway unless you
  want a second regional WAF/routing tier (defense in depth).
- **State** in **Azure SQL** / **Storage** / **Cosmos DB**, private endpoints from
  the baseline.
- **Secrets** in **Key Vault** (private endpoint); app reads via managed identity.
- **TLS** with Front Door **managed certificates**; **autoscale** on the App
  Service plan / Container Apps.

Use Application Gateway + Front Door together only when you need regional WAF,
mTLS, or complex path routing near the app; otherwise Front Door → private origin
is simpler and keeps a single edge.

---

## Public apps that need authentication

Authenticate **before** the app, at the platform edge:

### A. App Service / Container Apps "Easy Auth" (recommended, zero code)
Turn on **Authentication** on the app and add **Microsoft Entra ID** (or Google,
Facebook, Apple, any OIDC). The platform challenges unauthenticated users and
passes identity headers/claims to your code.

```bash
az webapp auth microsoft update -g $RG -n <app-name> \
  --client-id <entra-app-id> --issuer https://login.microsoftonline.com/<tenant>/v2.0 \
  --yes
az webapp auth update -g $RG -n <app-name> --enabled true \
  --unauthenticated-client-action RedirectToLoginPage
```

For an IdP other than Entra ID, add it as an OpenID Connect provider. The example
is Okta; pick your IdP under **Your values** to fill in its discovery URL, then
complete the `<…>` parts. Keep the client secret in the app setting named by
`--client-secret-setting-name` (ideally a Key Vault reference), and register
`https://app.example.com/.auth/login/okta/callback` as the redirect URI in the IdP.

```bash
# Sign-in IdP: Okta
az webapp config appsettings set -g $RG -n <app-name> \
  --settings OIDC_CLIENT_SECRET='@Microsoft.KeyVault(SecretUri=<secret-uri>)'
az webapp auth openid-connect add -g $RG --name <app-name> \
  --provider-name okta --client-id <client-id> \
  --client-secret-setting-name OIDC_CLIENT_SECRET \
  --openid-configuration https://<your-org>.okta.com/oauth2/default/.well-known/openid-configuration
az webapp auth update -g $RG -n <app-name> --enabled true \
  --unauthenticated-client-action RedirectToLoginPage
```

### B. Microsoft Entra ID for customers (CIAM) / External ID
For public sign-up and social/enterprise federation, back Easy Auth (or your app)
with **Microsoft Entra External ID**.

### C. Internal apps published to the internet — no inbound ports
Use **Microsoft Entra Application Proxy** (or Entra Private Access): the app stays
private, Entra pre-authenticates every user, and a connector makes the outbound
connection. Ideal "public access, fully authenticated" for employee apps.

### D. APIs
Front with **Azure API Management** and validate JWTs from Entra/any OIDC
(`validate-jwt` policy); add rate limits and quotas there.

> Keep Front Door's WAF in front regardless, and keep the app's **public network
> access Disabled** with Front Door reaching it over Private Link.

---

## Enable edge logging

Reuse the [baseline private Log Analytics workspace](README.md#6a-enable-logging).
Its Terraform module creates the workspace/private access and baseline logs,
not Front Door, Application Gateway or Firewall. Add diagnostic settings on
the **Front Door profile**, **Application Gateway**, and **Azure Firewall**
for the services you actually deploy:

```bash
LAW_ID=$(az monitor log-analytics workspace show -g $RG -n log-perimeter --query id -o tsv)
AFD_ID=$(az afd profile show -g $RG --profile-name afd-perimeter --query id -o tsv)
AGW_ID=$(az network application-gateway show -g $RG -n agw-perimeter --query id -o tsv)
FIREWALL_ID=$(az network firewall show -g $RG -n fw-edge --query id -o tsv)
# Omit undeployed optional services from this list.
for RESOURCE in "$AFD_ID" "$AGW_ID" "$FIREWALL_ID"; do
  LOGS=$(az monitor diagnostic-settings categories list --resource "$RESOURCE" \
    --query 'value[?categoryType==`Logs`].{category:name,enabled:`true`}' -o json)
  # Review the available categories and expected volume before enabling all.
  az monitor diagnostic-settings create --name perimeter-edge-logs \
    --resource "$RESOURCE" --workspace "$LAW_ID" \
    --export-to-resource-specific true --logs "$LOGS"
done
```

In each resource's **Monitoring ▸ Diagnostic settings ▸ Add**, select the
available access/WAF/health-probe or firewall categories and this workspace.
Front Door WAF logs are configured on the profile, not just the WAF policy.
Use resource-specific tables where supported (for example **AGWAccessLogs**,
**AGWFirewallLogs**, **AZFWApplicationRule**, **AZFWNetworkRule** and
**AZFWIdpsSignature**); Front Door logs use **AzureDiagnostics**. Configure
App Service/Container Apps application diagnostics separately; VNet flow logs
do not cover those services.

Create a **VNet flow log for the hub VNet** if it hosts network resources, using
the dedicated flow-log account and shared Network Watcher from the baseline.
The storage account must be in the hub's region. Retention is **30 days**;
Traffic Analytics is optional and adds cost. Reuse the existing workspace,
AMPLS and private DNS, rather than linking conflicting duplicate Monitor zones
to the same network. Connected hub readers need private routing and DNS to the
baseline endpoints.

Generate normal/WAF-blocked requests and an allowed/denied egress connection.
From a privately connected, authorized client, verify fresh records and rule
actions in the relevant tables, not merely that diagnostic settings exist.
Do not put tokens or secrets in application logs; review query-string/client-IP
data and reader RBAC. Enable Entra sign-in exports separately if required.

---

## Guardrails

- **WAF in Prevention mode** with the managed Default Rule Set; start new custom
  rules in Detection, then enforce. Enable **rate limiting** and **bot manager**.
- **Diagnostic settings**: send Front Door/App Gateway WAF logs and Firewall logs
  to Log Analytics; alert on blocked spikes and backend 5xx.
- **Azure DDoS Protection** on the public IPs.
- **Azure Policy**: require WAF on Application Gateways and Front Door; keep the
  baseline policies (no public IPs on NICs, PaaS public access disabled).
- **TLS 1.2+ only**; managed certificates; HSTS.

---

## Verify the edge

```bash
# 1. Public app reachable through Front Door:
curl -sI https://app.example.com | head -1                 # 200 (or 302 to login)
# 2. The origin is not reachable directly (public access Disabled / Private Link only):
curl -sI https://<app-name>.azurewebsites.net | head -1    # 403 / blocked
# 3. WAF blocks an attack pattern:
curl -s "https://app.example.com/?q=' OR 1=1--" -o /dev/null -w '%{http_code}\n'   # 403
# 4. The Application Gateway refuses a request that skipped Front Door (§5):
curl -sI --max-time 10 https://<app-gateway-public-ip>/ -k | head -1   # 403, or it times out
# 5. The rate limit trips: more than 1,000 requests in a minute from one address
for i in $(seq 1 1100); do curl -s -o /dev/null https://app.example.com/; done
curl -s -o /dev/null -w '%{http_code}\n' https://app.example.com/        # 429 (403 on some configurations)
# 6. From the app's console or a VM in snet-app, egress is filtered by the firewall:
curl -sI --max-time 10 https://api.stripe.com | head -1    # reaches the approved FQDN
curl -sI --max-time 10 https://example.com | head -1       # blocked by the firewall
# 7. Portal: app Networking shows Public access = Disabled; Front Door Private Link = Approved.
```

---

## Teardown

The edge shares the baseline's resource group, so remove it piece by piece to
keep the private baseline running. Azure Firewall, Application Gateway and Front
Door Premium all carry a fixed hourly or monthly charge, so they go first.

Remove the hub's flow log and edge diagnostic settings before deleting their
targets. Keep the baseline workspace, AMPLS, shared Network Watcher and retained
flow-log storage intact; export required evidence before deleting any log store.

```bash
# Front Door first. Deleting the profile removes its endpoint, origin group,
# origin (with its Private Link request on the app), route and security policy.
az afd profile delete -g $RG --profile-name afd-perimeter
az network front-door waf-policy delete -g $RG -n wafAfd

# Firewall: detach the app subnet's route table so egress stops pointing at the
# firewall, then delete the route table, the firewall, its policy and public IP.
az network vnet subnet update -g $RG --vnet-name vnet-perimeter -n snet-app --route-table null
az network route-table delete -g $RG -n rt-app-egress
az network firewall delete -g $RG -n fw-edge
az network firewall policy delete -g $RG -n fwpol-edge
az network public-ip delete -g $RG -n pip-fw

# Application Gateway, then its WAF policy and public IP
az network application-gateway delete -g $RG -n agw-perimeter
az network application-gateway waf-policy delete -g $RG -n waf-agw
az network public-ip delete -g $RG -n pip-agw

# The rule that let the gateway reach the app, the peering in both directions,
# then the hub VNet and the gateway subnet's NSG
az network nsg rule delete -g $RG --nsg-name nsg-app -n allow-appgw-https
az network vnet peering delete -g $RG -n app-to-edge --vnet-name vnet-perimeter
az network vnet peering delete -g $RG -n edge-to-app --vnet-name vnet-edge
az network vnet delete -g $RG -n vnet-edge
az network nsg delete -g $RG -n nsg-agw
```

To remove everything, baseline included, delete the resource group instead
(`az group delete -n $RG --yes --no-wait`).

---

## Doing it by hand (Azure portal)

### A. Hub VNet + peering
1. **Virtual networks ▸ Create** → `vnet-edge`, `10.1.0.0/16`; add subnets
   **AppGatewaySubnet** `10.1.0.0/24` and **AzureFirewallSubnet** `10.1.1.0/26`.
2. **vnet-edge ▸ Peerings ▸ + Add** → peer with `vnet-perimeter` (this creates
   both directions). Allow access both ways.

### B. Web gateway (Application Gateway + WAF)
3. **Web Application Firewall policies ▸ Create** → `waf-agw`, associate the
   **OWASP 3.2** managed rule set, Mode **Prevention**.
4. **Application gateways ▸ Create** → Tier **WAF V2**, VNet `vnet-edge` /
   **AppGatewaySubnet**, a new Standard public IP, WAF policy `waf-agw`. Backend
   pool = the app's private FQDN/IP; HTTPS listener with your certificate;
   routing rule → backend. Create.
5. In the **baseline** VNet, open `nsg-app` → **Inbound security rules ▸ Add**
   → source `10.1.0.0/24`, destination port 443, **Allow**, priority 130.

### C. Front Door Premium + WAF
6. **Front Door and CDN profiles ▸ Create ▸ Azure Front Door** (Premium). Add an
   **endpoint**, an **origin group**, and an **origin** = the App Gateway public
   IP *or* the App Service via **Private Link** (enable Private Link, then
   **Approve** the request on the app's Networking blade).
7. Create a **Front Door WAF policy** (Premium) with the **Default Rule Set** +
   **Bot Manager** + a **rate-limit** custom rule (1,000 requests per minute,
   action Block); attach it via a **Security policy** to the endpoint and
   custom domain.
8. Add your **custom domain** + managed certificate on the endpoint: create the
   `_dnsauth` TXT record it asks for, then the CNAME. On the **route**, tick
   **Redirect all traffic to use HTTPS** and set the forwarding protocol to
   **HTTPS only**.

### D. Firewall
9. **Firewall Policies ▸ Create** → `fwpol-edge`, tier **Premium**; **Threat
   intelligence** mode **Alert and deny**; **IDPS** mode **Alert and deny**.
   Under **Application rules**, add a rule collection that allows HTTPS from
   `10.0.0.0/16` only to your approved FQDNs.
10. **Firewalls ▸ Create** → `fw-edge`, Premium, in `vnet-edge`
    (**AzureFirewallSubnet**), new public IP, firewall policy `fwpol-edge`.
11. **Route tables ▸ Create** → `rt-app-egress`; add a route `0.0.0.0/0` →
    **Virtual appliance** = the firewall's private IP; associate it with
    `snet-app` in `vnet-perimeter`.

### E. Lock the origin to Front Door
12. **Network security groups ▸ Create** → `nsg-agw`. Inbound rules: allow 443
    from service tag **AzureFrontDoor.Backend**; allow 65200-65535 from
    **GatewayManager**; allow any from **AzureLoadBalancer**; deny everything
    else at priority 4096. Associate it with **AppGatewaySubnet**.
13. **Front Door profile ▸ Overview** → copy the **Front Door ID**. In
    `waf-agw` **▸ Custom rules ▸ Add**: if request header `X-Azure-FDID` **does
    not equal** that ID → **Block**, priority 5.

### F. Auth
14. Open the **App Service ▸ Authentication ▸ Add identity provider ▸ Microsoft**
    (Entra ID). Set **Restrict access = Require authentication**,
    **Unauthenticated requests = HTTP 302 redirect to login**. Save.

### G. Verify
15. Browse `https://app.example.com` (app or login); hit the raw
    `*.azurewebsites.net` host (**blocked**) and the gateway's public IP
    (**403**); send a SQLi-looking query (**403**); confirm App Service
    **Networking ▸ Public network access = Disabled**.

### H. Teardown
16. **Front Door and CDN profiles** → `afd-perimeter` → **Delete**. Then **Web
    Application Firewall policies** → delete `wafAfd`.
17. **vnet-perimeter ▸ Subnets ▸ snet-app** → set **Route table** to **None** →
    **Save**, then delete `rt-app-egress`. **Firewalls** → delete `fw-edge`,
    then the policy `fwpol-edge` and the public IP `pip-fw`.
18. **Application gateways** → delete `agw-perimeter`, then the WAF policy
    `waf-agw` and the public IP `pip-agw`.
19. In `nsg-app`, delete the rule `allow-appgw-https`. **vnet-edge ▸ Peerings**
    → delete the peering and confirm removing the matching one on
    `vnet-perimeter`. Then delete `vnet-edge` and `nsg-agw`.

To remove everything, baseline included, delete the resource group
`rg-perimeter` instead.

---

## Build it with Terraform

The same edge as a Terraform module, in [`terraform-edge/`](terraform-edge/).
It builds on the [baseline module](README.md#build-it-with-terraform): apply
that first, then hand three of its outputs to this one.

```bash
cd azure/terraform
terraform output vnet_id app_subnet_id log_analytics_workspace_id

cd ../terraform-edge
cp terraform.tfvars.example terraform.tfvars     # then put your real values in it
az login
terraform init
terraform plan                                    # read it before you apply
terraform apply
terraform output custom_domain_validation_token   # the _dnsauth TXT record
terraform output frontdoor_endpoint_host_name     # the CNAME target for the hostname
```

```hcl
# terraform.tfvars
subscription_id = "00000000-0000-0000-0000-000000000000"
location        = "eastus"
hostname        = "app.example.com"

app_vnet_id                = "<vnet_id from the baseline>"
app_subnet_id              = "<app_subnet_id from the baseline>"
log_analytics_workspace_id = "<log_analytics_workspace_id from the baseline>"

# The gateway's backend, and the listener certificate in Key Vault
backend_address                         = "10.0.1.10"
gateway_certificate_key_vault_secret_id = "<secret-id>"
gateway_identity_id                     = "<user-assigned-identity-id>"

# create_firewall = true   # Azure Firewall Premium, about $1,280 a month
```

The module has two shapes, and refuses a mixture at plan time:

- **Gateway as the origin** (the default): Front Door → Application Gateway →
  the private app. The gateway is always created together with the §5 lock,
  after its subnet's NSG is in place, so its public IP is never open.
- **Private Link origin** (the recommended pattern): set
  `create_application_gateway = false` and give
  `origin_private_link_resource_id` and `origin_private_link_host_name`. Front
  Door reaches the App Service directly; approve the connection on the app
  after the apply.

| Part of this guide                         | In the module                                                         |
| ------------------------------------------ | --------------------------------------------------------------------- |
| §1 Hub VNet and peering                    | Yes. Overlapping ranges are refused at plan time                       |
| §2 Application Gateway and WAF policy      | On by default (`create_application_gateway`), TLS 1.2 minimum, autoscaling one to two instances |
| §2 Listener certificate                    | Read from Key Vault. The vault, certificate and identity are yours     |
| §3 Front Door, WAF, route, custom domain   | Yes, with the rate limit (`rate_limit_requests_per_minute`)            |
| §3 Private Link approval, DNS records      | No. They sit on resources this module does not own; two outputs give the DNS values |
| §4 Firewall, policy and route table        | Opt-in (`create_firewall`, `firewall_allowed_fqdns`)                   |
| §5 Lock the origin to Front Door           | Always, whenever the gateway is built                                  |
| Authentication (Easy Auth, Entra)          | No. It is a setting of the app                                         |
| Edge logging                               | Diagnostic settings for Front Door, the gateway and the firewall. The hub VNet flow log is not included |

**Files**

- [`versions.tf`](terraform-edge/versions.tf): Terraform and provider versions
- [`variables.tf`](terraform-edge/variables.tf): every input
- [`main.tf`](terraform-edge/main.tf): the hub VNet, peering, Application Gateway and the origin lock
- [`frontdoor.tf`](terraform-edge/frontdoor.tf): Front Door, its WAF policy, route and custom domain
- [`firewall.tf`](terraform-edge/firewall.tf): Azure Firewall, its policy and the egress route table
- [`logging.tf`](terraform-edge/logging.tf): diagnostic settings to the baseline workspace
- [`outputs.tf`](terraform-edge/outputs.tf): IDs, the Front Door ID and the DNS values
- [`terraform.tfvars.example`](terraform-edge/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5 and
> `hashicorp/azurerm` 5.16.0, and its mocked plan tests pass. It has **not**
> been applied to a live subscription. Run `terraform validate`, read the plan
> and try it in a sandbox first. If the Key Vault is reachable only over a
> private endpoint, the gateway needs a way to it: link the vault's private
> DNS zone to `vnet-edge`, or allow trusted Azure services on the vault. State
> is local unless you add a backend.

Run `terraform test` with Terraform **1.7+** for
[`tests/edge.tftest.hcl`](terraform-edge/tests/edge.tftest.hcl). Mocked plans
check the WAF modes, that the gateway admits only Front Door and requires its
ID, the Front Door rate limit and HTTPS redirect, that the firewall is absent
unless asked for and Premium with IDPS when it is, and that impossible
combinations are refused. They create nothing and do not prove live behaviour.

---

## What it costs

| Component                                   | List price                                                    | About per month |
| ------------------------------------------- | ------------------------------------------------------------- | --------------- |
| Front Door Premium                          | $330/month + $0.015 per 10,000 requests + data transfer        | $330            |
| Front Door Standard                         | $35/month + $0.009 per 10,000 requests + data transfer         | $35             |
| Application Gateway WAF v2                  | $0.36/hour + $0.0144 per capacity unit-hour                    | $262.80         |
| Azure Firewall Premium                      | $1.75/hour + $0.016/GB                                         | $1,277.50       |
| Azure Firewall Standard                     | $1.25/hour + $0.016/GB                                         | $912.50         |
| Standard public IP, each                    | $0.005/hour                                                    | $3.65           |
| Edge diagnostics and hub flow logs          | Log Analytics ingestion/retention and Blob storage; reuse baseline private access | By usage |

Built exactly as in §1 to §5, with Front Door Premium, Application Gateway
WAF v2 and Azure Firewall Premium all running, the edge is about $1,880 a month
before traffic and logging. The recommended pattern needs only Front Door Premium in front
of a private App Service, about $330 plus the app, which is why this guide
treats the other two as optional. Front Door Standard is cheaper but cannot
reach a private origin over Private Link and has no managed WAF rule sets.

> List prices in US dollars for East US, checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/) before you budget.

---

## Checklist

- [ ] Hub/edge VNet CIDR doesn't overlap the app VNet; peering is established both ways.
- [ ] Application Gateway is **WAF_v2** with a managed-rule WAF policy in Prevention.
- [ ] Front Door Premium fronts the app; origin reached over **Private Link** (no public IP).
- [ ] A Front Door **WAF policy** (DRS + bot + rate limit) is attached to the endpoint.
- [ ] Azure Firewall inspects app egress (route table `0.0.0.0/0` → firewall) under a Premium policy with an FQDN allowlist.
- [ ] If Front Door uses the Application Gateway as its origin, the gateway admits only `AzureFrontDoor.Backend` and requires your `X-Azure-FDID`.
- [ ] App Service/Container Apps **public access Disabled**, VNet-integrated; state via private endpoints.
- [ ] Authenticated apps use Easy Auth / Entra ID (or Entra App Proxy for internal apps).
- [ ] WAF/Firewall diagnostics to Log Analytics; DDoS on public IPs; TLS 1.2+.
- [ ] Front Door, gateway, deployed firewall/application and hub flow logs deliver fresh records to retained, privately accessed destinations.
- [ ] Verification above passes.

---

## Trademarks

"Microsoft Azure" and the Azure logo are trademarks of the Microsoft group of
companies. The badge in this document is a simplified, stylized representation
used only to identify the platform this guide targets — it is **not** an official
Microsoft asset.
