<img src="logo.svg" alt="Microsoft Azure" height="52">

# Azure — Locked-Down VNet, Access Restricted to a Known IP Allowlist

This guide builds an Azure environment where:

1. **Every asset lives inside one Virtual Network (VNet)** — no VM has a public
   IP by default.
2. **There is no bastion/jump host.** Instead, *all* ingress is restricted to a
   single, centrally-managed **allowlist of known IP/CIDR ranges** (your offices,
   VPNs, admin workstations). The allowlist lives in one place — an **Azure IP
   Group** — and every NSG rule / firewall rule references it, so the perimeter
   is defined and updated in exactly one object.
3. **All Azure services are reached privately from inside the VNet** — PaaS
   services (Storage, SQL, Key Vault, …) are consumed over **Private Endpoints
   (Azure Private Link)** and resolve to private IPs via **Private DNS Zones**.
   Their own service firewalls deny public network access.

Logging has one narrowly scoped delivery exception: the dedicated Network
Watcher flow-log storage account permits **trusted Azure services**, while
ordinary public access is denied. Workload storage stays fully private; see
[Enable logging](#6a-enable-logging).

The same known set also gates the Azure portal and API, which no network rule
covers: see [Lock the portal and API to the allowlist](#lock-the-portal-and-api-to-the-allowlist).

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (Azure portal)](#doing-it-by-hand-azure-portal).
>
> **Prefer infrastructure as code?** The same build is a Terraform module: see
> [Build it with Terraform](#build-it-with-terraform).

---

## Reference architecture

```mermaid
flowchart TB
  known["Known networks: HQ, VPN, admins"] --> allow["Azure IP Group<br/>Single IP allowlist"]
  subgraph vnet["VNet: 10.0.0.0/16"]
    subgraph appnet["snet-app: 10.0.1.0/24"]
      app["Virtual machines<br/>No public IP"]
      ubuntu["Secure Ubuntu 24.04<br/>No public IP; Azure Monitor Agent"]
    end
    subgraph penet["snet-pe: 10.0.2.0/24"]
      endpoints["Private Endpoints<br/>Azure Private Link"]
    end
    dns["Private DNS Zones"]
    firewall["Optional Azure Firewall"]
    app --> endpoints
    ubuntu --> endpoints
  end
  allow -->|NSG ingress| app
  allow -->|NSG ingress| ubuntu
  endpoints -->|Logs over AMPLS| logs["Log Analytics<br/>Ubuntu syslog, activity and flow logs"]
  allow -.->|Optional firewall rules| firewall
  endpoints --> services["Storage, SQL, Key Vault, ACR<br/>Public network access disabled"]
```

<details>
<summary>Text version of the diagram</summary>

```
   Known networks only                  ┌────────────────────────────────────────────┐
   ┌─────────────────────┐              │          VNet  10.0.0.0/16                   │
   │ HQ    203.0.113.0/24 │             │                                              │
   │ VPN   198.51.100.7/32│──┐          │  ┌────────────────────────────────────────┐ │
   │ Admin 192.0.2.10/32  │  │ allow    │  │ snet-app 10.0.1.0/24                     │ │
   └─────────────────────┘  │ only     │  │  [VMs]  (no public IP)  NSG=allowlist     │ │
            │                └─────────▶│  └──────────────────┬─────────────────────┘ │
            │  (or VPN Gateway /         │                     │                        │
            │   ExpressRoute)            │  ┌──────────────────▼─────────────────────┐ │
            └───────────────────────────▶│  │ snet-pe 10.0.2.0/24                      │ │
       IP Group "ipg-perimeter-allowlist" │  │  Private Endpoints (Private Link):       │ │
       = the single known set,            │  │   Storage, SQL, Key Vault, ACR …          │ │
       referenced by every NSG/firewall   │  │  resolve via Private DNS Zones            │ │
                                          │  └──────────────────────────────────────────┘ │
                                          │  (optional) AzureFirewallSubnet + Azure Firewall│
                                          └────────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder   | Example                              | Meaning                        |
| ------------- | ------------------------------------ | ------------------------------ |
| `LOCATION`    | `eastus`                             | Target region                  |
| `RG`          | `rg-perimeter`                       | Resource group                 |
| The allowlist | `203.0.113.0/24`, `198.51.100.7/32`  | Your known-good source ranges  |
| `10.0.0.0/16` | —                                    | VNet address space             |

```bash
LOCATION=eastus
RG=rg-perimeter
az group create -n $RG -l $LOCATION
```

---

## 1. Create the VNet and subnets

> **Will this network ever connect to another cloud?** Two networks with the
> same range cannot be connected, and every baseline in this repository is
> written with the same one. Decide before you build, because a deployed
> network cannot simply be renumbered: on the site, enter a different
> **Network range** under **Your values** and every command, Terraform example
> and diagram in this guide moves to it. With Terraform, set `vnet_cidr`, `app_subnet_cidr` and
> `pe_subnet_cidr`. The
> [peering guides](../peering/aws-azure.md) are written for AWS at 10.0.0.0/16,
> Azure at 10.20.0.0/16 and Google Cloud at 10.40.0.0/16; avoid
> `10.1.0.0/16`, which the public-edge guides use.

```bash
az network vnet create -g $RG -n vnet-perimeter \
  --address-prefixes 10.0.0.0/16 \
  --subnet-name snet-app --subnet-prefixes 10.0.1.0/24

az network vnet subnet create -g $RG --vnet-name vnet-perimeter \
  -n snet-pe --address-prefixes 10.0.2.0/24
```

Turn on network policies for private endpoints in that subnet. By default, NSG
rules and route tables are ignored for traffic to a private endpoint; with the
policy enabled they apply:

```bash
az network vnet subnet update -g $RG --vnet-name vnet-perimeter -n snet-pe \
  --private-endpoint-network-policies Enabled
```

No subnet gets a public IP. Outbound internet is off by default on newer
deployments; keep it that way and reach Azure services via Private Link.

---

## 2. The allowlist — the single "known set of IP/CIDRs"

Put every trusted source range into one **IP Group**. This object *is* the
perimeter: change access for the whole environment by editing it, never by
touching individual rules.

```bash
az network ip-group create -g $RG -n ipg-perimeter-allowlist -l $LOCATION \
  --ip-addresses 203.0.113.0/24 198.51.100.7/32 192.0.2.10/32
```

**To change who can reach the environment later**, edit the group once — every
NSG and firewall rule that references it updates automatically:

```bash
# Replace the full set (simplest, idempotent)
az network ip-group update -g $RG -n ipg-perimeter-allowlist \
  --ip-addresses 203.0.113.0/24 198.51.100.7/32 203.0.113.64/26
```

The group needs **at least one** range and takes as many as you need: one
office, or an office plus a VPN plus a few admins. To **add** a network, list
the current ranges plus the new one; to **remove** one, list the ranges without
it. Then refresh everything that copies the ranges by value: the NSG rule in
§3 (re-run its `ALLOW=` line and the three `allow-*` rules), the Conditional Access named
location in §6, and the Ubuntu host firewall in §6b (`ufw allow` /
`ufw delete allow`). With Terraform, editing the one variable updates all of
them.

> IP Groups are referenced directly by **Azure Firewall** rules. NSG rules take
> an array of prefixes via `--source-address-prefixes`; to keep a single source
> of truth, drive both from the same list (e.g. a variable in your IaC, or read
> the IP Group and feed it into the NSG rule as shown below).

---

## 3. Network Security Group restricted to the allowlist

The NSG is the per-subnet/NIC filter. Default-deny inbound is already in effect;
add explicit allows **only** for the known ranges, then an explicit deny to make
intent obvious.

```bash
az network nsg create -g $RG -n nsg-app -l $LOCATION

# Pull the allowlist from the IP Group so there is one source of truth
ALLOW=$(az network ip-group show -g $RG -n ipg-perimeter-allowlist \
        --query "ipAddresses" -o tsv | tr '\n' ' ')

# Allow SSH/RDP/HTTPS from known networks only
az network nsg rule create -g $RG --nsg-name nsg-app -n allow-ssh \
  --priority 100 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes $ALLOW --destination-port-ranges 22 \
  --destination-address-prefixes '*'

az network nsg rule create -g $RG --nsg-name nsg-app -n allow-rdp \
  --priority 110 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes $ALLOW --destination-port-ranges 3389 \
  --destination-address-prefixes '*'

az network nsg rule create -g $RG --nsg-name nsg-app -n allow-https \
  --priority 120 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes $ALLOW --destination-port-ranges 443 \
  --destination-address-prefixes '*'

# Explicit deny-all inbound (belt and suspenders over the implicit deny)
az network nsg rule create -g $RG --nsg-name nsg-app -n deny-all-inbound \
  --priority 4096 --direction Inbound --access Deny --protocol '*' \
  --source-address-prefixes '*' --destination-port-ranges '*' \
  --destination-address-prefixes '*'

# Attach to the app subnet
az network vnet subnet update -g $RG --vnet-name vnet-perimeter -n snet-app \
  --network-security-group nsg-app
```

> **No rule uses `Internet` or `*` as a source.** Every allow references the
> known ranges. Re-run the three `allow-*` rules whenever the IP Group changes,
> or manage the whole NSG from IaC that reads the IP Group.

> `deny-all-inbound` sits above Azure's built-in allows, so it also blocks
> traffic from other subnets in the VNet and load balancer health probes. If
> your workloads talk to each other, add an allow for the `VirtualNetwork`
> service tag (and `AzureLoadBalancer`, if you use one) at a higher priority.

### Reaching private VMs without public IPs

Since no VM has a public IP, connect from an allowlisted network via a **VPN
Gateway** or **ExpressRoute** — then the allowlist is your on-prem / VPN client
CIDRs, and administration arrives over the private tunnel. This is the most
locked-down option and needs no inbound public rule at all.

```bash
# Sketch: site-to-site VPN. Fill in your on-prem gateway IP and address space.
az network vnet subnet create -g $RG --vnet-name vnet-perimeter \
  -n GatewaySubnet --address-prefixes 10.0.255.0/27
# az network vnet-gateway create ... (SKU, public IP for the gateway, BGP, etc.)
```

---

## 4. Optional — Azure Firewall as the single egress/ingress choke point

If you want one enforced choke point referencing the IP Group natively (and
central logging), deploy Azure Firewall. Its rules take the IP Group directly:

```bash
az network vnet subnet create -g $RG --vnet-name vnet-perimeter \
  -n AzureFirewallSubnet --address-prefixes 10.0.0.0/26

az network firewall create -g $RG -n fw-perimeter -l $LOCATION
# DNAT/network rule example: allow the known set to a workload, nothing else
az network firewall network-rule create -g $RG -f fw-perimeter \
  --collection-name allowlist-in --name mgmt --priority 100 --action Allow \
  --protocols TCP --source-ip-groups ipg-perimeter-allowlist \
  --destination-addresses 10.0.1.0/24 --destination-ports 22 3389 443
```

Route the app subnet's `0.0.0.0/0` through the firewall's private IP with a route
table if you adopt this pattern.

---

## 5. Private access to Azure services ("accessed locally to the VNet")

Each PaaS service gets a **Private Endpoint** in `snet-pe` and has public network
access **disabled**. A **Private DNS Zone** makes the public hostname resolve to
the private IP inside the VNet.

### Storage account example

```bash
az storage account create -g $RG -n stperimeter$RANDOM -l $LOCATION \
  --sku Standard_LRS --kind StorageV2 \
  --public-network-access Disabled --default-action Deny

SA_ID=$(az storage account show -g $RG -n <storage-name> --query id -o tsv)

# Private DNS zone + link to the VNet
az network private-dns zone create -g $RG -n privatelink.blob.core.windows.net
az network private-dns link vnet create -g $RG -n link-blob \
  --zone-name privatelink.blob.core.windows.net \
  --virtual-network vnet-perimeter --registration-enabled false

# Private endpoint, auto-registering its A record in the zone
az network private-endpoint create -g $RG -n pe-blob -l $LOCATION \
  --vnet-name vnet-perimeter --subnet snet-pe \
  --private-connection-resource-id "$SA_ID" \
  --group-id blob --connection-name blob-conn

az network private-endpoint dns-zone-group create -g $RG \
  --endpoint-name pe-blob -n zg-blob \
  --private-dns-zone privatelink.blob.core.windows.net --zone-name blob
```

Repeat for other services, changing the **group-id** and **private DNS zone**:

| Service        | `group-id`    | Private DNS zone                          |
| -------------- | ------------- | ----------------------------------------- |
| Blob storage   | `blob`        | `privatelink.blob.core.windows.net`       |
| Azure SQL DB   | `sqlServer`   | `privatelink.database.windows.net`        |
| Key Vault      | `vault`       | `privatelink.vaultcore.azure.net`         |
| Cosmos DB      | `Sql`         | `privatelink.documents.azure.com`         |
| ACR            | `registry`    | `privatelink.azurecr.io`                  |

### Private Azure SQL example

```bash
az sql server create -g $RG -n sql-perimeter$RANDOM -l $LOCATION \
  --admin-user sqladmin --admin-password '<strong-secret>'
az sql server update -g $RG -n <sql-name> --set publicNetworkAccess=Disabled

SQL_ID=$(az sql server show -g $RG -n <sql-name> --query id -o tsv)
az network private-dns zone create -g $RG -n privatelink.database.windows.net
az network private-dns link vnet create -g $RG -n link-sql \
  --zone-name privatelink.database.windows.net \
  --virtual-network vnet-perimeter --registration-enabled false
az network private-endpoint create -g $RG -n pe-sql -l $LOCATION \
  --vnet-name vnet-perimeter --subnet snet-pe \
  --private-connection-resource-id "$SQL_ID" \
  --group-id sqlServer --connection-name sql-conn
az network private-endpoint dns-zone-group create -g $RG \
  --endpoint-name pe-sql -n zg-sql \
  --private-dns-zone privatelink.database.windows.net --zone-name sqlServer
```

With `publicNetworkAccess=Disabled`, the service is unreachable from the internet
entirely; the only path is the private endpoint inside the VNet.

---

## 6. Deny public exposure by policy (defense in depth)

Use **Azure Policy** so a future change can't bypass the allowlist or expose a
service publicly. Assign built-in policies (deny effect) such as:

- *Network interfaces should not have public IPs*
- *Storage accounts should disable public network access* /
  *Storage accounts should use private link*
- *Azure SQL should disable public network access* / *should use private link*
- *Key Vault should disable public network access*
- *Subnets should be associated with a Network Security Group*
- A custom deny policy rejecting NSG rules whose `sourceAddressPrefix` is
  `Internet`, `*`, or `0.0.0.0/0` on inbound — forcing the allowlist.

```bash
# Example assignment of a built-in (replace the definition id for your tenant)
az policy assignment create --name deny-public-ip \
  --scope "/subscriptions/<sub-id>/resourceGroups/$RG" \
  --policy "83a86a26-fd1f-447c-b59d-e51f44264114"   # "Network interfaces should not have public IPs"
```

### Lock the portal and API to the allowlist

NSGs and Private Link decide which packets reach your resources. The Azure
portal, CLI and Resource Manager API are a separate door: with valid credentials
they work from anywhere. **Microsoft Entra Conditional Access** closes it. Define
the known ranges as a *named location*, then block Azure management sign-ins
from everywhere else. Conditional Access needs Microsoft Entra ID P1 or P2.

Entra cannot read the IP Group, so the ranges are entered again here: update
both when the allowlist changes. Conditional Access is managed through Microsoft
Graph rather than `az`, so the scripted route is Microsoft Graph PowerShell:

```powershell
# Install-Module Microsoft.Graph     (run as a Conditional Access Administrator)
Connect-MgGraph -Scopes "Policy.ReadWrite.ConditionalAccess","Policy.Read.All","Application.Read.All"

# 1. The known networks, as a trusted named location
$location = New-MgIdentityConditionalAccessNamedLocation -BodyParameter @{
  "@odata.type" = "#microsoft.graph.ipNamedLocation"
  displayName   = "Perimeter known networks"
  isTrusted     = $true
  ipRanges      = @(
    @{ "@odata.type" = "#microsoft.graph.iPv4CidrRange"; cidrAddress = "203.0.113.0/24" },
    @{ "@odata.type" = "#microsoft.graph.iPv4CidrRange"; cidrAddress = "198.51.100.7/32" },
    @{ "@odata.type" = "#microsoft.graph.iPv4CidrRange"; cidrAddress = "192.0.2.10/32" }
  )
}

# 2. Block Azure management (portal, CLI, PowerShell, Resource Manager) from
#    anywhere else. It starts in report-only mode: read the sign-in logs, then
#    change state to "enabled".
New-MgIdentityConditionalAccessPolicy -BodyParameter @{
  displayName = "Block Azure management outside known networks"
  state       = "enabledForReportingButNotEnforced"
  conditions  = @{
    users          = @{ includeUsers = @("All"); excludeGroups = @("<emergency-access-group-object-id>") }
    applications   = @{ includeApplications = @("797f4846-ba00-4fd7-ba43-dac1f8f63013") }   # Windows Azure Service Management API
    clientAppTypes = @("all")
    locations      = @{ includeLocations = @("All"); excludeLocations = @($location.Id) }
  }
  grantControls = @{ operator = "OR"; builtInControls = @("block") }
}
```

> **This policy can lock out the whole tenant.** Exclude a group that holds
> your emergency-access accounts, start in report-only mode, read the sign-in
> logs, and only then switch the policy on. The target also covers the Microsoft
> Entra admin center, so a mistake has to be fixed from an allowed address or
> from an excluded account. [If you get locked out](#if-you-get-locked-out)
> covers the recovery.
>
> Three limits to know. It applies to people: service principals need
> Conditional Access for workload identities, and managed identities are never
> covered, so keep their role assignments narrow. It is checked when a token is
> issued: turn on **Strictly enforce location policies** under *Session* if a
> token must stop working the moment it leaves the allowlist. And Entra sees
> IPv6 when the client has it, so list your IPv6 egress ranges beside the IPv4
> ones.

---

## 6a. Enable logging

Use a **Log Analytics workspace** for the subscription **Activity Log** and
workload **Blob read/write/delete logs**. Enable **virtual network flow logs**
for `vnet-perimeter` into a separate, same-region storage account. Retain
workspace and flow logs for **30 days**. Use VNet flow logs, **not new NSG flow
logs**, whose creation was retired in July 2025.

The Terraform module enables these by default. It creates **Azure Monitor
Private Link Scope (AMPLS)** and private endpoints/DNS for workspace access and
flow-log reads. Public workspace ingestion and queries are disabled; platform
diagnostic delivery is not blocked by these workspace settings. Log Analytics
uses Entra authentication, not shared workspace keys.

For a CLI build, start with the workspace and private access:

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
VNET_ID=$(az network vnet show -g $RG -n vnet-perimeter --query id -o tsv)
LAW_ID=$(az monitor log-analytics workspace create -g $RG -n log-perimeter \
  -l $LOCATION --sku PerGB2018 --retention-time 30 --query id -o tsv)
LAW_GUID=$(az monitor log-analytics workspace show -g $RG -n log-perimeter \
  --query customerId -o tsv)
AMPLS_ID=$(az resource create -g $RG -n ampls-perimeter --location global \
  --resource-type Microsoft.Insights/privateLinkScopes --api-version 2021-07-01-preview \
  --properties '{"accessModeSettings":{"queryAccessMode":"PrivateOnly","ingestionAccessMode":"PrivateOnly"}}' \
  --query id -o tsv)
az monitor private-link-scope scoped-resource create -g $RG \
  --scope-name ampls-perimeter --name workspace --linked-resource "$LAW_ID"
az network private-endpoint create -g $RG -n pe-monitor -l $LOCATION \
  --vnet-name vnet-perimeter --subnet snet-pe --group-id azuremonitor \
  --private-connection-resource-id "$AMPLS_ID" --connection-name monitor-conn

# Reuse the blob private DNS zone/link created in section 5.
# If you skipped workload storage, create that zone and VNet link first.
for ZONE in privatelink.monitor.azure.com privatelink.oms.opinsights.azure.com \
  privatelink.ods.opinsights.azure.com privatelink.agentsvc.azure-automation.net; do
  az network private-dns zone create -g $RG -n "$ZONE"
  az network private-dns link vnet create -g $RG -z "$ZONE" -n link-monitor \
    --virtual-network "$VNET_ID" --registration-enabled false
done
ZONE_ID=$(az network private-dns zone show -g $RG -n privatelink.monitor.azure.com --query id -o tsv)
az network private-endpoint dns-zone-group create -g $RG --endpoint-name pe-monitor \
  -n zg-monitor --private-dns-zone "$ZONE_ID" --zone-name monitor
for ZONE in privatelink.oms.opinsights.azure.com privatelink.ods.opinsights.azure.com \
  privatelink.agentsvc.azure-automation.net privatelink.blob.core.windows.net; do
  ZONE_ID=$(az network private-dns zone show -g $RG -n "$ZONE" --query id -o tsv)
  az network private-endpoint dns-zone-group add -g $RG --endpoint-name pe-monitor \
    -n zg-monitor --private-dns-zone "$ZONE_ID" --zone-name "$ZONE"
done
az resource update --ids "$LAW_ID" \
  --set properties.publicNetworkAccessForIngestion=Disabled \
        properties.publicNetworkAccessForQuery=Disabled \
        properties.features.disableLocalAuth=true \
        properties.features.enableLogAccessUsingOnlyResourcePermissions=false

az monitor diagnostic-settings subscription create -n perimeter-activity \
  --location "$LOCATION" --workspace "$LAW_ID" \
  --logs '[{"category":"Administrative","enabled":true},{"category":"Security","enabled":true},{"category":"ServiceHealth","enabled":true},{"category":"Alert","enabled":true},{"category":"Recommendation","enabled":true},{"category":"Policy","enabled":true},{"category":"Autoscale","enabled":true},{"category":"ResourceHealth","enabled":true}]'
# Workload storage from section 5; this is not the flow-log account.
STORAGE_ID=$(az storage account show -g $RG -n <storage-name> --query id -o tsv)
az monitor diagnostic-settings create -n perimeter-blob-access \
  --resource "$STORAGE_ID/blobServices/default" --workspace "$LAW_ID" \
  --export-to-resource-specific true \
  --logs '[{"category":"StorageRead","enabled":true},{"category":"StorageWrite","enabled":true},{"category":"StorageDelete","enabled":true}]'

# Dedicated flow-log storage: selected networks plus trusted-service delivery.
FLOW_STORAGE="flperimeter$(date +%s)"
FLOW_ID=$(az storage account create -g $RG -n "$FLOW_STORAGE" -l $LOCATION \
  --sku Standard_LRS --kind StorageV2 --min-tls-version TLS1_2 \
  --public-network-access Enabled --default-action Deny --bypass AzureServices \
  --allow-blob-public-access false --query id -o tsv)
az network private-endpoint create -g $RG -n pe-flow-logs -l $LOCATION \
  --vnet-name vnet-perimeter --subnet snet-pe --group-id blob \
  --private-connection-resource-id "$FLOW_ID" --connection-name flow-logs-conn
BLOB_ZONE_ID=$(az network private-dns zone show -g $RG \
  -n privatelink.blob.core.windows.net --query id -o tsv)
az network private-endpoint dns-zone-group create -g $RG --endpoint-name pe-flow-logs \
  -n zg-flow-logs --private-dns-zone "$BLOB_ZONE_ID" --zone-name blob
az provider register --namespace Microsoft.Insights --wait
az network watcher configure --locations "$LOCATION" --enabled true \
  --resource-group NetworkWatcherRG
az network watcher flow-log create --location "$LOCATION" \
  --resource-group NetworkWatcherRG --name perimeter-vnet-flow \
  --vnet "$VNET_ID" --storage-account "$FLOW_ID" \
  --enabled true --log-version 2 --retention 30
```

**Delivery exception:** Network Watcher needs trusted-service access to its
dedicated storage account. `defaultAction=Deny` blocks ordinary public clients;
the private Blob endpoint is for readers. Do not reuse the workload account,
open all networks, or set its public access to Enabled. If a deny-public-storage
Azure Policy is assigned, create an explicitly reviewed exemption **only for
this flow-log account**, not the whole resource group. The module does not
create that exemption or turn on Traffic Analytics.

Network Watcher is a **shared regional resource**. The module looks up
`NetworkWatcher_<location>` in `NetworkWatcherRG`; customize
`network_watcher_name` / `network_watcher_resource_group_name` if yours differs.
The deployer needs permissions for subscription diagnostic settings and the
watcher's resource group, not just the baseline resource group.

Grant **Log Analytics Reader** on the workspace and **Storage Blob Data Reader**
on the flow account only to authorized investigators. Query from a connected
private client; the Azure portal's log-query requests also require that private
reachability. Generate §7's allowed/refused traffic and a workload Blob request,
then verify fresh records after several minutes:

```bash
az network watcher flow-log show --location "$LOCATION" \
  --resource-group NetworkWatcherRG --name perimeter-vnet-flow
az monitor log-analytics query --workspace "$LAW_GUID" \
  --analytics-query 'AzureActivity | where TimeGenerated > ago(1h) | take 10'
az monitor log-analytics query --workspace "$LAW_GUID" \
  --analytics-query 'StorageBlobLogs | where TimeGenerated > ago(1h) | take 10'
az storage blob list --account-name "$FLOW_STORAGE" \
  --container-name insights-logs-flowlogflowevent --auth-mode login -o table
```

Flow logs do **not** cover every managed service (including App Service and
Container Apps) or traffic at private-endpoint NICs. Use service diagnostic
settings for those workloads. Activity Log export is not an Entra sign-in
export or SQL statement audit; configure those explicitly if you need them.
See [VNet flow-log coverage](https://learn.microsoft.com/en-us/azure/network-watcher/vnet-flow-logs-overview)
and [private Azure Monitor access](https://learn.microsoft.com/en-us/azure/azure-monitor/fundamentals/private-link-configure).

---

## 6b. A secure Ubuntu workload that ships its logs

A workload to prove the design end to end: an **Ubuntu 24.04 LTS** VM in
`snet-app` with **no public IP** and key-only SSH, reached over your VPN or
ExpressRoute from an allowlisted network. The **Azure Monitor Agent** sends its
syslog to the private workspace from §6a **through the Private Link scope**:
nothing leaves the VNet. The Terraform module builds it by default
(`create_ubuntu`; give it `ubuntu_admin_ssh_public_key`).

What makes it secure:

| Layer    | Setting                                                                          |
| -------- | -------------------------------------------------------------------------------- |
| Network  | `snet-app` behind `nsg-app`, no public IP, default outbound access off          |
| VM       | **Trusted Launch**: Secure Boot and vTPM; system-assigned identity for the agent |
| SSH      | Key only. Passwords, keyboard-interactive, root login, agent/TCP/X11 forwarding all off |
| Kernel   | Reverse-path filtering, no redirects or source routing, martians logged, `kptr`/`dmesg`/ptrace/BPF restricted |
| Host     | `ufw` denies inbound except the allowlist on the allowed ports, so the host repeats the NSG |
| Logs     | `auth`, `authpriv`, `cron`, `daemon`, `kern`, `syslog`, `user` at Info and above → `Syslog` table |

The agent reads its configuration from a **data collection endpoint**. Because
the workspace accepts private ingestion only, that endpoint must also join
`ampls-perimeter`, or the agent never learns what to collect. VM extensions are
delivered by the Azure host, so installing the agent needs no internet path.

```bash
VM_NAME=vm-perimeter-ubuntu
DCE_ID=$(az monitor data-collection endpoint create -g $RG -n dce-perimeter \
  -l $LOCATION --kind Linux --public-network-access Disabled --query id -o tsv)
az monitor private-link-scope scoped-resource create -g $RG \
  --scope-name ampls-perimeter --name data-collection-endpoint --linked-resource "$DCE_ID"

cat > dcr.json <<EOF
{"location":"$LOCATION","kind":"Linux","properties":{
 "dataCollectionEndpointId":"$DCE_ID",
 "dataSources":{"syslog":[{"name":"ubuntu-syslog","streams":["Microsoft-Syslog"],
   "facilityNames":["auth","authpriv","cron","daemon","kern","syslog","user"],
   "logLevels":["Info","Notice","Warning","Error","Critical","Alert","Emergency"]}]},
 "destinations":{"logAnalytics":[{"name":"workspace","workspaceResourceId":"$LAW_ID"}]},
 "dataFlows":[{"streams":["Microsoft-Syslog"],"destinations":["workspace"]}]}}
EOF
DCR_ID=$(az monitor data-collection rule create -g $RG -n dcr-perimeter-ubuntu-syslog \
  --location $LOCATION --rule-file dcr.json --query id -o tsv)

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
EOF

VM_ID=$(az vm create -g $RG -n $VM_NAME -l $LOCATION \
  --image Canonical:ubuntu-24_04-lts:server:latest --size Standard_B2s \
  --vnet-name vnet-perimeter --subnet snet-app \
  --public-ip-address "" --nsg "" \
  --security-type TrustedLaunch --enable-secure-boot true --enable-vtpm true \
  --admin-username perimeteradmin --ssh-key-values ~/.ssh/id_ed25519.pub \
  --authentication-type ssh --assign-identity \
  --custom-data ubuntu-cloud-init.yaml --query id -o tsv)

# The name configurationAccessEndpoint is fixed by Azure.
az monitor data-collection rule association create --name configurationAccessEndpoint \
  --resource "$VM_ID" --endpoint-id "$DCE_ID"
az monitor data-collection rule association create --name dcra-ubuntu-syslog \
  --resource "$VM_ID" --rule-id "$DCR_ID"
az vm extension set -g $RG --vm-name $VM_NAME \
  --name AzureMonitorLinuxAgent --publisher Microsoft.Azure.Monitor \
  --enable-auto-upgrade true
```

`--nsg ""` stops `az vm create` adding a NIC-level group: the subnet's `nsg-app`
already applies. Check it is hardened and logging (allow ten minutes for the
first records):

```bash
az vm show -g $RG -n $VM_NAME --query securityProfile   # secureBoot + vTPM true
az vm run-command invoke -g $RG -n $VM_NAME --command-id RunShellScript --scripts \
  "sshd -T | grep -E 'passwordauth|permitrootlogin'; ufw status verbose; systemctl is-active azuremonitoragent"
az monitor log-analytics query --workspace "$LAW_GUID" --analytics-query \
  "Syslog | where Computer == '$VM_NAME' | summarize count() by Facility | order by count_ desc"
```

If a fresh VM sends nothing, open `pe-monitor` ▸ **DNS configuration**: it must
list the endpoint's `*.handler.control.monitor.azure.com` and
`*.ingest.monitor.azure.com` names. An endpoint added to the scope after the
private endpoint was created may need its DNS zone group recreated.

> **Patching with no internet.** The VM cannot reach the Ubuntu mirrors, so
> `unattended-upgrades` and `apt` have nothing to fetch. Either **rebuild** from
> the latest `Canonical:ubuntu-24_04-lts:server:latest` image on a schedule
> (with Terraform, `terraform apply -replace='azurerm_linux_virtual_machine.ubuntu[0]'`),
> or give the VNet a private package mirror or an allowlisted proxy (Azure
> Firewall from §4) and point apt at it. Packages such as `auditd` and
> `fail2ban` need the same mirror.

---

## 7. Verify the perimeter

```bash
# 1. From an ALLOWLISTED source: management/app ports connect.
Test-NetConnection <vm-private-ip-or-lb> -Port 443        # PowerShell: succeeds

# 2. From a NON-allowlisted source: the same port is refused / times out.
Test-NetConnection <vm-private-ip-or-lb> -Port 22         # expect fail

# 3. From a VM INSIDE the VNet: PaaS hostnames resolve to PRIVATE IPs (10.0.2.x),
#    and the public internet is not reachable.
nslookup <storage-name>.blob.core.windows.net             # -> 10.0.2.x
nslookup <sql-name>.database.windows.net                  # -> 10.0.2.x
curl -m 5 https://example.com                             # expect timeout

# 4. The storage/SQL firewall rejects public access:
az storage blob list --account-name <storage-name> -c x --auth-mode login
#   from outside the VNet -> 403 / network-restricted

# 5. Once the Conditional Access policy is on, management sign-in is refused
#    outside the known networks. From a non-allowlisted machine:
az login                                                  # blocked (AADSTS53003)
```

---

## 8. Teardown

Export any evidence you must keep first. Remove the flow log and subscription
diagnostic setting before deleting their destinations; both are outside the
baseline resource group:

```bash
az network watcher flow-log delete --location "$LOCATION" \
  --resource-group NetworkWatcherRG --name perimeter-vnet-flow
az monitor diagnostic-settings subscription delete --name perimeter-activity
az group delete -n $RG --yes --no-wait
```

Deleting the resource group removes the VNet, endpoints, NSGs, IP Group and
services and log destinations together. Do **not** delete the shared regional
Network Watcher. Terraform removes the diagnostic settings and flow log in
dependency order, but it does not preserve their data when you destroy the
workspace or storage account.

---

## Doing it by hand (Azure portal)

Everything in §1–§6 can be built in the **Azure portal** (portal.azure.com) with
no CLI.

### A. Resource group + VNet
1. **Resource groups ▸ Create** → name `rg-perimeter`, Region (e.g. *East US*) →
   **Review + create**.
2. Search **Virtual networks ▸ Create**. *Basics*: RG `rg-perimeter`, Name
   `vnet-perimeter`, Region. *IP addresses* tab: address space `10.0.0.0/16`;
   delete the default subnet; **+ Add subnet** `snet-app` `10.0.1.0/24`;
   **+ Add subnet** `snet-pe` `10.0.2.0/24` → **Review + create**.
3. Open **VNet ▸ Subnets ▸ snet-pe** → set **Private endpoint network policies**
   as needed (Enabled keeps NSGs effective on the subnet) → **Save**.

### B. The allowlist (IP Group)
4. Search **IP groups ▸ Create** → RG, Name `ipg-perimeter-allowlist`, Region →
   *Next: IP addresses* → add `203.0.113.0/24`, `198.51.100.7/32`,
   `192.0.2.10/32` → **Create**. *(IP Groups are referenced natively by Azure
   Firewall; the NSG rules below take the same CIDRs directly.)*

### C. NSG restricted to the allowlist
5. Search **Network security groups ▸ Create** → RG, Name `nsg-app`, Region →
   **Create**.
6. Open **nsg-app ▸ Inbound security rules ▸ + Add**. Add three **Allow** rules —
   Source = **IP Addresses**, Source IP/CIDR =
   `203.0.113.0/24,198.51.100.7/32,192.0.2.10/32`, Destination *Any*,
   Service/port **SSH 22** (then **RDP 3389**, then **HTTPS 443**), Priority
   `100/110/120`. Add a final rule Priority `4096`, Source *Any*, Port *Any*,
   Action **Deny** (explicit deny-all).
7. **nsg-app ▸ Subnets ▸ + Associate** → VNet `vnet-perimeter`, Subnet `snet-app`.

### D. Private endpoints + disabling public access (per PaaS service)
8. Create/open a **Storage account** → **Networking** blade → **Public network
   access = Disabled** → **Save**.
9. Same account → **Networking ▸ Private endpoint connections ▸ + Private
   endpoint** (or **Private Link Center ▸ Create**). *Basics*: RG, name `pe-blob`,
   region. *Resource*: this storage account, **Target sub-resource = blob**.
   *Virtual network*: `vnet-perimeter` / `snet-pe`. *DNS*: **Integrate with
   private DNS zone = Yes** — the portal creates
   `privatelink.blob.core.windows.net` and links it to the VNet for you →
   **Create**.
10. Repeat for **Azure SQL** (SQL server ▸ Networking ▸ Public access = Disable;
    add a private endpoint, sub-resource `sqlServer`), **Key Vault** (`vault`),
    **ACR** (`registry`), **Cosmos DB** (`Sql`). Each wizard with "Integrate with
    private DNS zone = Yes" wires the private DNS automatically.

### E. Private admin access (no bastion, no public IP)
11. For reachability without a public IP, create a **Virtual network gateway**
    (search → Create; choose SKU, a new *GatewaySubnet*, a public IP for the
    gateway) and connect your site/VPN. The allowlist then equals your on-prem /
    VPN client ranges. *(Provisioning takes ~30–45 min.)*

### F. Guardrails (Azure Policy)
12. Search **Policy ▸ Assignments ▸ Assign policy** → Scope = `rg-perimeter` →
    assign built-ins with **Deny** effect: *Network interfaces should not have
    public IPs*, *Storage accounts should disable public network access*,
    *Azure SQL … disable public network access*, *Subnets should be associated
    with a Network Security Group* → **Assign**.
13. **Microsoft Entra admin center ▸ Entra ID ▸ Conditional Access ▸ Named
    locations ▸ IP ranges location** → name `Perimeter known networks`, tick
    **Mark as trusted location**, add `203.0.113.0/24`, `198.51.100.7/32`,
    `192.0.2.10/32` (and your IPv6 egress ranges) → **Create**.
14. **Conditional Access ▸ Policies ▸ New policy** → name `Block Azure management
    outside known networks`. **Users**: include *All users*, exclude your
    emergency-access group. **Target resources ▸ Resources (formerly cloud
    apps)**: select **Windows Azure Service Management API**. **Network**:
    Configure *Yes*, include *Any network or location*, exclude *Selected
    networks and locations* → `Perimeter known networks`. **Grant**: **Block
    access**. Set **Enable policy** to **Report-only** → **Create**. Read the
    sign-in logs for a few days, then switch it to **On**.

### G. Verify in the portal
15. **VM ▸ Networking** → **no public IP**, NIC is on `nsg-app`.
16. **nsg-app ▸ Inbound rules** → sources are your CIDRs only; deny-all present.
17. **Storage / SQL ▸ Networking** → **Public network access = Disabled**;
    **Private endpoint ▸ Connection state = Approved**.
18. **Private DNS zones ▸ privatelink.\*.…** → an **A record** maps the service
    to a `10.0.2.x` address.
19. **Conditional Access ▸ Sign-in logs** → a sign-in to Azure management from
    outside the known networks shows the policy result **Failure** (or
    **Report-only: Failure** before you switch it on).

---

### H. Logging in the portal

1. **Log Analytics workspaces ▸ Create** → `log-perimeter`, this resource group
   and region; retention **30 days**. **Azure Monitor Private Link Scopes ▸
   Create** → `ampls-perimeter`, ingestion/query access **Private only**, add
   this workspace. Create a private endpoint in `snet-pe` with all five DNS
   zones from §6a, reusing the existing Blob zone.
2. Workspace **Network isolation** → disable public ingestion and queries;
   disable local authentication and require workspace-level reader access.
3. **Monitor ▸ Activity log ▸ Export Activity Logs** → add a diagnostic setting
   for all categories to this workspace. Workload storage **Monitoring ▸
   Diagnostic settings ▸ Blob** → enable **StorageRead**, **StorageWrite**,
   **StorageDelete** to the workspace using resource-specific tables.
4. Create a separate standard, same-region flow-log storage account. Networking:
   selected networks, no public client ranges, **trusted Azure services**
   allowed; anonymous Blob access off. Add a private Blob endpoint/DNS and
   narrowly scoped reader RBAC.
5. **Network Watcher ▸ Flow logs ▸ Create** → target **virtual network**
   `vnet-perimeter`, choose that storage account, retention **30 days**.
   Leave Traffic Analytics off unless separately reviewed. Verify delivered
   flow-log blobs and workspace records, not just Enabled switches.

### I. The secure Ubuntu VM in the portal

1. **Monitor ▸ Data Collection Endpoints ▸ Create** → `dce-perimeter`, this
   region. **Networking**: public access **Disabled**. Then **Azure Monitor
   Private Link Scopes ▸ ampls-perimeter ▸ Azure Monitor Resources ▸ Add** →
   the endpoint.
2. **Virtual machines ▸ Create** → `vm-perimeter-ubuntu`; image **Ubuntu Server
   24.04 LTS**; **Security type: Trusted launch** with Secure Boot and vTPM;
   size `Standard_B2s`; **SSH public key** authentication only. **Networking**:
   `vnet-perimeter` / `snet-app`, **Public IP: None**, **NIC network security
   group: None** (the subnet's `nsg-app` applies). **Management**: enable the
   **system-assigned managed identity**; boot diagnostics off. **Advanced ▸
   Custom data**: paste `ubuntu-cloud-init.yaml` from §6b with your ranges.
   **Create**.
3. **Monitor ▸ Data Collection Rules ▸ Create** → `dcr-perimeter-ubuntu-syslog`,
   platform **Linux**, endpoint `dce-perimeter`. **Resources**: add the VM and
   tick **Enable Data Collection Endpoints** with `dce-perimeter`. **Collect and
   deliver**: **Linux Syslog**, facilities `auth`, `authpriv`, `cron`, `daemon`,
   `kern`, `syslog`, `user` at **LOG_INFO**, destination `log-perimeter`.
   Creating the rule installs the Azure Monitor Agent on the VM.
4. After ten minutes: **log-perimeter ▸ Logs** → `Syslog | take 20` shows the
   VM's records; the VM's **Extensions** blade lists `AzureMonitorLinuxAgent`
   as **Provisioning succeeded**.

---

## Build it with Terraform

The same baseline as a Terraform module, in [`terraform/`](terraform/). The
allowlist is one variable, `allowlist`. It feeds the IP Group, the NSG rule
and, if you switch it on, the Conditional Access named location, so the ranges
are no longer typed in three places.

```bash
cd azure/terraform
cp terraform.tfvars.example terraform.tfvars     # then put your real values in it
az login
terraform init
LOCATION=eastus
az network watcher configure --locations "$LOCATION" --enabled true \
  --resource-group NetworkWatcherRG               # needed by default logging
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
ubuntu_admin_ssh_public_key = "ssh-ed25519 AAAA... you@example.com"
```

The list takes **one network or more**. To admit a network, add a line; to
remove one, delete its line; then `terraform plan` and `terraform apply`. The
IP Group, the NSG rule, the named location and the Ubuntu host firewall all
change together. An empty list or a `/0` entry is refused at plan time.

| Part of this guide           | In the module                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------- |
| §1 VNet and subnets          | Yes. Both subnets have default outbound access switched off                       |
| §2–§3 Allowlist and NSG      | Yes. One variable feeds the IP Group and the NSG rule                             |
| §4 Azure Firewall            | No. It is optional in the guide too                                               |
| §5 Private endpoints         | Storage by default, Azure SQL with `create_sql`. One row adds another service     |
| §6 Azure Policy              | One built-in assignment (`assign_policies`)                                       |
| §6 Portal and API            | Opt-in (`create_conditional_access`), and report-only until you change the state  |
| §6a Logging                  | On by default: private Log Analytics, subscription/Blob diagnostics and VNet flow logs; shared Network Watcher must exist |
| §6b Secure Ubuntu            | On by default (`create_ubuntu`): Trusted Launch Ubuntu 24.04, Azure Monitor Agent, private data collection endpoint |
| VPN gateway                  | No                                                                                |

**Files**

- [`versions.tf`](terraform/versions.tf): Terraform and provider versions
- [`variables.tf`](terraform/variables.tf): every input, starting with the allowlist
- [`main.tf`](terraform/main.tf): the network, allowlist, private endpoints and Conditional Access
- [`logging.tf`](terraform/logging.tf): private log access, destinations, diagnostics and retention
- [`ubuntu.tf`](terraform/ubuntu.tf): the secure Ubuntu VM, its cloud-init hardening and syslog collection
- [`outputs.tf`](terraform/outputs.tf): IDs and addresses for your own workloads
- [`terraform.tfvars.example`](terraform/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5,
> `hashicorp/azurerm` 5.16.0, `azuread` 3.10.0 and `random` 3.9.1; logging's mocked
> plan tests also pass. It has **not** been applied to a live subscription.
> Run `terraform validate`, read the plan and test delivery in a sandbox.
> State is local unless you add a backend.

Run `terraform test` with Terraform **1.7+** for
[`tests/logging.tftest.hcl`](terraform/tests/logging.tftest.hcl). Mocked tests
cover logging privacy/retention, disabled logging, builds without workload
storage, the Ubuntu VM's hardening and agent wiring, and a one-network
allowlist. They create no Azure resources and do not prove live delivery.

---

## What it costs

The network itself is free: the VNet, subnets, NSGs, the IP Group and Azure
Policy carry no charge. What you pay for is each private door you open, and the
gateway that gets you in.

| Component                              | List price                                        | About per month |
| -------------------------------------- | ------------------------------------------------- | --------------- |
| Private endpoint, each                 | $0.01/hour + $0.01/GB each way                    | $7.30           |
| Private DNS zone, each                 | $0.50/month + $0.40 per million queries           | $0.50           |
| VPN gateway `VpnGw1AZ`                 | $0.21/hour                                        | $153.30         |
| Azure Firewall Basic (optional, §4)    | $0.395/hour + $0.065/GB                           | $288.35         |
| Azure Firewall Standard (optional, §4) | $1.25/hour + $0.016/GB                            | $912.50         |
| Conditional Access (§6)                | Needs Microsoft Entra ID P1, licensed per user    | Per user        |
| Logging private endpoints and DNS (§6a) | Two additional endpoints and four additional DNS zones | About $16.60 before data |
| Log Analytics, VNet flow logs and Blob storage | Ingestion, retained GB and storage operations; table-specific retention pricing | By usage |
| Ubuntu VM `Standard_B2s` with 30 GB Standard SSD (§6b) | $0.0416/hour + $2.40/month disk | $32.77 |

The storage and SQL endpoints with their two DNS zones come to about $16 a
month. The VPN gateway is the main fixed cost, and Azure Firewall, if you add
it, outweighs everything else in the baseline. Logging adds the private access
cost above plus usage; the network-only estimate does not include that usage.

> List prices in US dollars for East US, checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/) before you budget.

---

## If you get locked out

An allowlist with no bastion has one predictable failure. The address you
connect from changes (the office ISP renumbers, the VPN egress moves, someone
removes the wrong range) and the perimeter keeps out the people who run it.
Plan the way back in before you need it.

**Before it happens**

- Keep at least two independent ranges in the allowlist, such as the office and
  the VPN egress, so one changing does not strand you.
- Keep a route to your workloads that does not depend on the allowlist: **Run Command** and the **Serial console**, which go through the Azure control plane.
- Keep one identity outside the console and API restriction: your emergency-access accounts. Give
  it strong MFA and alert on every use.
- Know how to see what changed and put it back: the Activity log records every change to the IP Group and the NSG.

### You can reach the portal, but not your workloads

Your address is no longer in the IP Group. Update it, then push the same
ranges into the NSG rules, which hold their own copy:

```bash
az network ip-group update -g $RG -n ipg-perimeter-allowlist \
  --ip-addresses 203.0.113.0/24 198.51.100.7/32 <your-current-ip>/32

ALLOW=$(az network ip-group show -g $RG -n ipg-perimeter-allowlist \
        --query "ipAddresses" -o tsv | tr '\n' ' ')
for RULE in allow-ssh allow-rdp allow-https; do
  az network nsg rule update -g $RG --nsg-name nsg-app -n $RULE \
    --source-address-prefixes $ALLOW
done

# Who changed what in the last week?
az monitor activity-log list -g $RG --offset 7d \
  --query "[].{when:eventTimestamp, who:caller, what:operationName.value}" -o table
```

In the portal: **IP groups ▸ ipg-perimeter-allowlist ▸ IP addresses**, then
**nsg-app ▸ Inbound security rules** and edit the source of each allow rule.

### You need a shell on a VM right now

Run Command goes through the Azure control plane and the VM agent, not through
the NSG, so it works whatever the allowlist says:

```bash
az vm run-command invoke -g $RG -n <vm-name> \
  --command-id RunShellScript --scripts "systemctl status <service>"
```

Use `RunPowerShellScript` on Windows. When a VM's own network or SSH
configuration is what broke, open **VM ▸ Help ▸ Serial console** in the portal
instead. It needs boot diagnostics enabled on the VM.

### The portal and API refuse you too

Conditional Access is blocking the address you are on.

1. Sign in with an **emergency-access account** from the group the policy
   excludes.
2. In **Microsoft Entra admin center ▸ Conditional Access**, add your address
   to the *Perimeter known networks* location, or set the policy back to
   **Report-only** while you work out what changed.

If no account is excluded and nobody can reach an allowed address, the only
route left is a Microsoft support case to prove you own the tenant, which takes
days. That is the whole reason for the excluded group.

---

## Checklist

- [ ] One **IP Group** holds the entire known allowlist; NSG/firewall rules derive from it.
- [ ] NSG inbound allows reference the known ranges only — **no** `Internet`/`*`/`0.0.0.0/0` source; explicit deny-all present.
- [ ] No VM has a public IP; private admin access is over VPN Gateway/ExpressRoute (or allowlisted LB).
- [ ] Workload PaaS services have `publicNetworkAccess=Disabled` and a Private Endpoint in `snet-pe`; the dedicated flow-log delivery exception is reviewed.
- [ ] A Private DNS Zone is linked to the VNet for each service so hostnames resolve privately.
- [ ] Azure Policy denies public IPs and public service access.
- [ ] Activity/Blob diagnostics and VNet flow-log blobs are delivering; retention is configured and public workspace access is disabled.
- [ ] The Ubuntu VM has no public IP, Trusted Launch and key-only SSH, and its `Syslog` records reach the workspace through the private data collection endpoint.
- [ ] Log readers use private endpoints and narrow Entra RBAC; evidence is exported before teardown.
- [ ] Conditional Access blocks Azure management sign-ins outside the known networks; emergency-access accounts are excluded and tested.
- [ ] The way back in is tested: a second allowlisted range, Run Command, and an emergency-access account.
- [ ] Verification §7 passes from both an allowlisted and a non-allowlisted source.

---

## Trademarks

"Microsoft Azure" and the Azure logo are trademarks of the Microsoft group of
companies. The badge in this document is a simplified, stylized representation
used only to identify the platform this guide targets — it is **not** an official
Microsoft asset. For official brand assets and the conditions for their use, see
Microsoft's Trademark & Brand Guidelines.
