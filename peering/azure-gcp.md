# Azure + Google Cloud network peering

Connect an Azure VNet to a Google Cloud VPC using an **active-active VPN
Gateway, HA VPN, IKEv2 and BGP**. This is cross-cloud Site-to-Site VPN, not
native VNet/VPC peering. Workloads remain private; the VPN gateways use public
IPs for encrypted IPsec transport over the internet.

> **Before connecting existing baselines:** both use 10.0.0.0/16. Readdress
> or rebuild the networks/subnets to use a non-overlapping plan first. The
> examples below reserve `10.20.0.0/16` for Azure and `10.40.0.0/16` for Google
> Cloud. Editing a route, an allowlist or the diagram does not renumber resources.
> A baseline not built yet can start at another range: set **Network range**
> under **Your values** in the [Azure](../azure/README.md) or
> [Google Cloud](../gcp/README.md) baseline, and this guide follows it.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (consoles)](#doing-it-by-hand-consoles). Two Azure settings
> have no CLI option and are portal steps either way; they are marked.

## Connection diagram

```mermaid
flowchart LR
  subgraph azure["Azure VNet: 10.20.0.0/16"]
    a["Private workloads: 10.20.1.0/24"] <--> ag["Active-active VPN Gateway: ASN 65515"]
    a --> al["Log Analytics: gateway, flow and audit logs"]
  end
  ag <-->|"2 HA VPN tunnels: IKEv2 + BGP"| gg
  subgraph gcp["Google Cloud VPC: 10.40.0.0/16"]
    gg["HA VPN + Cloud Router: ASN 64514"] <--> g["Private workloads: 10.40.1.0/24"]
    g --> gl["Cloud Logging: VPN, firewall, flow and audit logs"]
  end
```

<details>
<summary>Text version of the diagram</summary>

```
 ┌─ Azure VNet  10.20.0.0/16 ─────────────┐                    ┌─ Google Cloud VPC  10.40.0.0/16 ───────┐
 │ [ Private workloads 10.20.1.0/24 ]     │                    │ [ Private workloads 10.40.1.0/24 ]     │
 │    │ logs              ▲               │                    │    │ logs              ▲               │
 │    ▼                   ▼               │  2 IPsec tunnels   │    ▼                   ▼               │
 │ [ Log Analytics  ]  [ Active-active   ]│◀──────────────────▶│ [ Cloud Logging  ]  [ HA VPN + Router ]│
 │   gateway, flow       VPN GW ASN 65515 │    IKEv2 + BGP     │   VPN, firewall       ASN 64514        │
 │                                        │encrypted, internet │                                        │
 └────────────────────────────────────────┘                    └────────────────────────────────────────┘
   Only the gateways have public IPs. No workload does.
```

</details>

## 1. Reserve addresses and ASNs

| Setting | Azure | Google Cloud |
| --- | --- | --- |
| Network range | `10.20.0.0/16` VNet | Reserve `10.40.0.0/16` for VPC subnets |
| Workload subnet | `10.20.1.0/24` | `10.40.1.0/24` |
| Gateway subnet | `GatewaySubnet`: `10.20.255.0/27` | Managed HA VPN gateway |
| BGP ASN | `65515` | `64514` |
| Public endpoints | Two active-active public IPs | Two HA VPN interface IPs |

A Google Cloud VPC has no enclosing CIDR; its ranges belong to subnets.
Use a custom-mode network. Check all connected subnets, service ranges, edge
networks and office networks for overlap. Use scoped network-administration
and logging-configuration permissions.

| Tunnel | Inside CIDR | Azure custom BGP address | Cloud Router BGP address |
| --- | --- | --- | --- |
| Interface 0 to Azure instance 0 | `169.254.21.0/30` | `169.254.21.1` | `169.254.21.2` |
| Interface 1 to Azure instance 1 | `169.254.22.0/30` | `169.254.22.1` | `169.254.22.2` |

Azure APIPA BGP addresses must use `169.254.21.*` or `169.254.22.*`;
the tunnel /30 ranges must be unused across all connected Cloud Routers.

The commands use these names, which match the [Azure](../azure/README.md) and
[Google Cloud](../gcp/README.md) baselines; change them if yours differ.

```bash
LOCATION=eastus; RG=rg-perimeter
export PROJECT=perimeter-prod REGION=us-central1
gcloud config set project $PROJECT
VNET=vnet-perimeter            # the Azure VNet, already readdressed
NETWORK=net-perimeter          # the Google Cloud VPC, already readdressed

# One pre-shared key per tunnel. Store them in a secrets manager; here they
# exist only as shell variables.
PSK1=k$(openssl rand -hex 24); PSK2=k$(openssl rand -hex 24)
```

## 2. Create the Azure gateway

An active-active, zone-redundant, route-based gateway with BGP. Passing two
public IPs is what makes it active-active.

```bash
az network vnet subnet create -g $RG --vnet-name $VNET -n GatewaySubnet \
  --address-prefixes 10.20.255.0/27
for N in 0 1; do
  az network public-ip create -g $RG -n pip-vpn-$N -l $LOCATION \
    --sku Standard --allocation-method Static --zone 1 2 3
done

# Takes 30 to 45 minutes.
az network vnet-gateway create -g $RG -n vgw-perimeter -l $LOCATION --vnet $VNET \
  --public-ip-addresses pip-vpn-0 pip-vpn-1 --gateway-type Vpn --vpn-type RouteBased \
  --sku VpnGw2AZ --vpn-gateway-generation Generation2 --asn 65515

AZ_IP0=$(az network public-ip show -g $RG -n pip-vpn-0 --query ipAddress -o tsv)
AZ_IP1=$(az network public-ip show -g $RG -n pip-vpn-1 --query ipAddress -o tsv)
```

Do not attach an NSG or a default-route UDR to `GatewaySubnet`.

> **Portal step: custom APIPA addresses.** The Azure CLI has no option for
> these. In **Virtual network gateways ▸ vgw-perimeter ▸ Configuration**, add
> custom Azure APIPA BGP address `169.254.21.1` to instance 0 and
> `169.254.22.1` to instance 1, then **Save**. The same page shows which public
> IP belongs to which instance: `AZ_IP0` must be instance 0's.

## 3. Create Google Cloud's HA VPN

A Cloud Router that advertises only the workload subnet, an HA VPN gateway, an
external peer gateway holding the two Azure public IPs, and one tunnel per
interface. The cipher flags pin one suite; their values are case-sensitive and
cannot be changed after the tunnel is created.

```bash
gcloud compute routers create cr-vpn --network $NETWORK --region $REGION \
  --asn 64514 --advertisement-mode custom --set-advertisement-ranges 10.40.1.0/24
gcloud compute vpn-gateways create vpn-perimeter --network $NETWORK --region $REGION
GCP_IP0=$(gcloud compute vpn-gateways describe vpn-perimeter --region $REGION \
  --format='value(vpnInterfaces[0].ipAddress)')
GCP_IP1=$(gcloud compute vpn-gateways describe vpn-perimeter --region $REGION \
  --format='value(vpnInterfaces[1].ipAddress)')

gcloud compute external-vpn-gateways create peer-azure --interfaces 0=$AZ_IP0,1=$AZ_IP1

tunnel() {   # tunnel <interface> <key> <router-ip> <azure-bgp-ip>
  gcloud compute vpn-tunnels create tun-azure-$1 --region $REGION \
    --vpn-gateway vpn-perimeter --interface $1 \
    --peer-external-gateway peer-azure --peer-external-gateway-interface $1 \
    --ike-version 2 --shared-secret "$2" --router cr-vpn \
    --phase1-encryption AES-CBC-256 --phase1-integrity HMAC-SHA2-256-128 \
    --phase1-prf PRF-HMAC-SHA2-256 --phase1-dh Group-14 \
    --phase2-encryption AES-CBC-256 --phase2-integrity HMAC-SHA2-256-128 \
    --phase2-pfs Group-14
  gcloud compute routers add-interface cr-vpn --region $REGION \
    --interface-name if-azure-$1 --vpn-tunnel tun-azure-$1 --ip-address $3 --mask-length 30
  gcloud compute routers add-bgp-peer cr-vpn --region $REGION \
    --peer-name azure-$1 --interface if-azure-$1 --peer-ip-address $4 --peer-asn 65515
}
tunnel 0 $PSK1 169.254.21.2 169.254.21.1
tunnel 1 $PSK2 169.254.22.2 169.254.22.1
```

Choose global dynamic routing if learned routes must be visible to subnets
outside this region (`gcloud compute networks update $NETWORK --bgp-routing-mode global`).
The accepted cipher names are in Google's
[supported IKE ciphers](https://docs.cloud.google.com/network-connectivity/docs/vpn/concepts/supported-ike-ciphers)
list.

## 4. Finish the Azure connections

One local network gateway and one connection per Google interface, with the
same cipher suite.

```bash
connect() {   # connect <n> <google-interface-ip> <google-bgp-address> <pre-shared-key>
  az network local-gateway create -g $RG -n lng-gcp-$1 -l $LOCATION \
    --gateway-ip-address $2 --asn 64514 --bgp-peering-address $3
  az network vpn-connection create -g $RG -n cn-gcp-$1 -l $LOCATION \
    --vnet-gateway1 vgw-perimeter --local-gateway2 lng-gcp-$1 \
    --shared-key "$4" --enable-bgp
  az network vpn-connection ipsec-policy add -g $RG --connection-name cn-gcp-$1 \
    --ike-encryption AES256 --ike-integrity SHA256 --dh-group DHGroup14 \
    --ipsec-encryption AES256 --ipsec-integrity SHA256 --pfs-group PFS2048 \
    --sa-lifetime 3600 --sa-max-size 102400000
}
connect 0 $GCP_IP0 169.254.21.2 $PSK1
connect 1 $GCP_IP1 169.254.22.2 $PSK2
unset PSK1 PSK2
```

> **Portal step: each connection's custom BGP address.** This has no CLI
> option either. In each connection's **Configuration**, turn on **Enable
> Custom BGP Addresses** and pick `169.254.21.1` for `cn-gcp-0` and
> `169.254.22.1` for `cn-gcp-1`, following the official interoperability
> walkthrough. Do not reuse the first custom address for both connections.

Store keys securely, never in the repository, screenshots, shell history or
logs. This design uses **two Google HA VPN tunnels**, one on each interface,
unlike AWS's four-tunnel mapping. Availability depends on both providers'
complete topology, configuration and service terms, not just tunnel count.

## 5. Restrict routes, application access and DNS

```bash
# One narrow application rule each way. The admin allowlists are not touched.
az network nsg rule create -g $RG --nsg-name nsg-app -n allow-gcp-app-https \
  --priority 210 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.40.1.0/24 --destination-port-ranges 443
gcloud compute firewall-rules create allow-azure-app-https \
  --network=$NETWORK --direction=INGRESS --action=ALLOW --rules=tcp:443 \
  --source-ranges=10.20.1.0/24 --target-tags=perimeter --priority=900 --enable-logging
# The baseline denies all egress, so calls towards Azure need their own allow.
gcloud compute firewall-rules create allow-egress-azure-app \
  --network=$NETWORK --direction=EGRESS --action=ALLOW --rules=tcp:443 \
  --destination-ranges=10.20.1.0/24 --target-tags=perimeter --priority=900 --enable-logging

# What each side learned from the other
az network vnet-gateway list-learned-routes -g $RG -n vgw-perimeter -o table
gcloud compute routers get-status cr-vpn --region=$REGION
```

- Verify Azure workload effective routes learn `10.40.1.0/24` from BGP and
  Cloud Router learns the expected Azure prefixes. Check regional/global
  route visibility, route propagation and any UDRs or inspection appliances.
- Do not advertise or accept an internet default route. Review advertised and
  learned prefixes and apply supported route controls. Neither native VNet
  peering nor VPC peering makes this connection automatically transitive.
- Keep the office/admin allowlist separate. The rules above allow TCP 443 from
  `10.40.1.0/24` to only the required Azure workload and from `10.20.1.0/24`
  to only the required Google workload. Apply narrow NSG, Google firewall
  and Ubuntu `ufw` rules, including return paths. Do not open all
  private ranges or grant remote networks administrative access.
- For private DNS, use **Azure DNS Private Resolver** and **Cloud DNS inbound
  forwarding/outbound forwarding zones**, with linked private zones and
  suffix-specific rules. Allow TCP/UDP 53 only for resolver paths. Cloud DNS
  outbound forwarding requires a return route for its documented
  `35.199.192.0/19` source range; follow the forwarding-target requirements.
- VPN connectivity does not automatically export Google Private Service Access
  ranges or authorize Private Service Connect/Azure Private Endpoints.
  Configure supported hybrid endpoint access, DNS, IAM and any VPC Service
  Controls policies separately; keep public service access disabled.

The Google half of the DNS forwarding is below. The Azure half (DNS Private
Resolver, its endpoints and a forwarding ruleset) is in
[Microsoft's resolver quickstart](https://learn.microsoft.com/en-us/azure/dns/dns-private-resolver-get-started-portal).

```bash
gcloud dns policies create inbound-from-azure --networks=$NETWORK \
  --description="Inbound forwarding for the Azure connection" --enable-inbound-forwarding
gcloud compute addresses list --filter='purpose = "DNS_RESOLVER"' \
  --format='csv(address, region, subnetwork)'          # the inbound entry points
gcloud dns managed-zones create fwd-azure --dns-name=<azure-private-zone>. \
  --description="Forward Azure private names" --visibility=private --networks=$NETWORK \
  --forwarding-targets=<azure-resolver-inbound-ip>
gcloud compute routers update cr-vpn --region $REGION \
  --add-advertisement-ranges 35.199.192.0/19
```

## 6. Enable logs and verify

The two Google firewall rules in §5 log their decisions. Send the Azure
gateway's diagnostics to the baseline workspace, and route Cloud VPN's logs to
the baseline bucket:

```bash
GW_ID=$(az network vnet-gateway show -g $RG -n vgw-perimeter --query id -o tsv)
LAW_ID=$(az monitor log-analytics workspace show -g $RG -n log-perimeter --query id -o tsv)
az monitor diagnostic-settings create --name perimeter-vpn-logs \
  --resource "$GW_ID" --workspace "$LAW_ID" \
  --logs '[{"category":"GatewayDiagnosticLog","enabled":true},{"category":"TunnelDiagnosticLog","enabled":true},{"category":"RouteDiagnosticLog","enabled":true},{"category":"IKEDiagnosticLog","enabled":true}]'

gcloud logging sinks create perimeter-vpn-logs \
  "logging.googleapis.com/projects/$PROJECT/locations/$REGION/buckets/perimeter-logs" \
  --log-filter='resource.type="vpn_gateway" OR resource.type="gce_router"'
```

1. Keep Azure VPN Gateway **Diagnostic settings** pointed at Log Analytics
   with the gateway, tunnel, route and IKE categories. Retain 30 days or your
   policy's period. Keep baseline Activity Log export and VNet flow logs
   enabled.
2. Verify Google **Cloud VPN logs/metrics** and Cloud Router BGP status.
   The sink above routes VPN logs to the baseline log bucket, with 30-day
   retention or your policy's period; keep firewall logging on the new rules
   and retain VPC Flow Logs and audit logs.
3. Confirm delivery and restrict log readers. Alert on tunnel/BGP loss and
   unexpected routes. Budget for gateways, tunnel hours, data transfer, DNS
   resolvers and logs.

```bash
# Both tunnels should report Connected / ESTABLISHED, with routes learned
for N in 0 1; do
  az network vpn-connection show -g $RG -n cn-gcp-$N --query connectionStatus -o tsv
done
az network vnet-gateway list-bgp-peer-status -g $RG -n vgw-perimeter -o table
az network vnet-gateway list-learned-routes -g $RG -n vgw-perimeter -o table
gcloud compute vpn-tunnels list --filter="region:$REGION" \
  --format='table(name,status,detailedStatus)'
gcloud compute routers get-status cr-vpn --region=$REGION
```

Work through the [checklist](#checklist) before calling the connection done.

## 7. Teardown

Remove the application rules and DNS forwarding first, then the connections and
tunnels, then the gateways. Delete gateways, the Cloud Router, public IPs and
resolver endpoints only if this connection owns them. Keep shared baselines,
allowlists and required audit logs.

```bash
# The application rules, DNS forwarding and the log sink
az network nsg rule delete -g $RG --nsg-name nsg-app -n allow-gcp-app-https
gcloud compute firewall-rules delete allow-azure-app-https allow-egress-azure-app -q
gcloud dns managed-zones delete fwd-azure -q
gcloud dns policies update inbound-from-azure --networks=""
gcloud dns policies delete inbound-from-azure -q
gcloud logging sinks delete perimeter-vpn-logs -q

# Azure: connections and local network gateways, then the gateway and its addresses
for N in 0 1; do
  az network vpn-connection delete -g $RG -n cn-gcp-$N
  az network local-gateway delete -g $RG -n lng-gcp-$N
done
az monitor diagnostic-settings delete --name perimeter-vpn-logs --resource "$GW_ID"
az network vnet-gateway delete -g $RG -n vgw-perimeter
az network public-ip delete -g $RG -n pip-vpn-0
az network public-ip delete -g $RG -n pip-vpn-1
az network vnet subnet delete -g $RG --vnet-name $VNET -n GatewaySubnet

# Google Cloud: BGP peers and interfaces, tunnels, then the gateways and router
for N in 0 1; do
  gcloud compute routers remove-bgp-peer cr-vpn --region $REGION --peer-name azure-$N
  gcloud compute routers remove-interface cr-vpn --region $REGION --interface-name if-azure-$N
  gcloud compute vpn-tunnels delete tun-azure-$N --region $REGION -q
done
gcloud compute external-vpn-gateways delete peer-azure -q
gcloud compute vpn-gateways delete vpn-perimeter --region $REGION -q
gcloud compute routers delete cr-vpn --region $REGION -q
```

## Doing it by hand (consoles)

### A. The Azure gateway

1. Add **GatewaySubnet**, `10.20.255.0/27`, to the selected non-overlapping
   VNet. Do not attach an NSG or a default-route UDR to the gateway subnet.
2. Create a **VPN**, **Route-based** virtual network gateway using a supported
   non-Basic SKU, such as **VpnGw2AZ**, and the region's supported zone
   settings. Allocate two **Standard, static** public IPs.
3. Enable **active-active** and **BGP**, ASN `65515`. Set custom APIPA address
   `169.254.21.1` on instance 0 and `169.254.22.1` on instance 1.
4. Record the two public IPs and their instance mapping.

### B. Google Cloud's HA VPN

5. Create a **Cloud Router** in the selected VPC and VPN region, ASN `64514`.
   Use custom advertisements for required local subnet ranges, initially
   `10.40.1.0/24`, not `0.0.0.0/0`. Choose global dynamic routing if learned
   routes must be visible to subnets outside this region.
6. Create an **HA VPN gateway** in the same VPC and region. Record interface
   0 and interface 1 public IPs.
7. Create an **external peer VPN gateway** with **two interfaces**, containing
   Azure instance 0 and instance 1 public IPs respectively.
8. Create two HA VPN tunnels: Google interface **0** to Azure peer interface
   **0**, and Google interface **1** to Azure peer interface **1**. Use
   **IKEv2** and a distinct, strong pre-shared key per tunnel.
9. Attach each tunnel to the Cloud Router. For tunnel 0, create a router
   interface `169.254.21.2/30` and BGP peer `169.254.21.1`, ASN `65515`.
   For tunnel 1, use router interface `169.254.22.2/30` and peer
   `169.254.22.1`, ASN `65515`.

### C. The Azure connections

10. Create two **Local network gateways**, pointing to the two Google HA VPN
    public IPs. Enable BGP with peer ASN `64514` and respective Google BGP
    addresses `169.254.21.2` and `169.254.22.2`.
11. Create two **Site-to-site (IPsec)** connections using these local network
    gateways, with BGP enabled and each tunnel's matching pre-shared key.
12. Map each connection to its corresponding custom Azure APIPA address
    (`169.254.21.1` or `169.254.22.1`) and instance, following the official
    interoperability walkthrough. Do not reuse the first custom address for
    both connections.
13. Match IKEv2/IPsec policies on both sides. One compatible example is Phase 1
    AES256 / SHA256 / DH14 and Phase 2 AES256 / SHA256 / PFS14; check current
    gateway support.

### D. Routes, rules, DNS and logs

14. Add the application rules from [§5](#5-restrict-routes-application-access-and-dns):
    one inbound rule on the Azure **network security group** `nsg-app`; in
    Google Cloud **VPC network ▸ Firewall**, one ingress and one egress rule
    for target tag `perimeter`, with **Logs: On**.
15. Set up DNS forwarding in **DNS private resolvers** and **Cloud DNS** (a
    forwarding zone and an inbound server policy), following the bullets in §5.
16. **vgw-perimeter ▸ Monitoring ▸ Diagnostic settings ▸ Add** → the gateway,
    tunnel, route and IKE log categories, sent to `log-perimeter`.
    **Logging ▸ Log Router ▸ Create sink** → the filter from
    [§6](#6-enable-logs-and-verify), destination the `perimeter-logs` bucket.

### E. Teardown

17. Delete in the order of [§7](#7-teardown): the rules and DNS forwarding, the
    two Azure connections and local network gateways, the Azure gateway and
    its public IPs, then the Google BGP sessions and tunnels, the external
    peer gateway, HA VPN gateway and Cloud Router.

## What it costs

| Component                                     | List price                                                        | About per month |
| --------------------------------------------- | ----------------------------------------------------------------- | --------------- |
| Azure VPN Gateway, VpnGw2AZ                   | $0.54/hour, with the first 10 site-to-site tunnels included       | $394.20         |
| Azure VPN Gateway, VpnGw1AZ instead           | $0.21/hour, lower throughput                                      | $153.30         |
| Azure Standard public IP, two                 | $0.005/hour each                                                  | $7.30           |
| Google Cloud HA VPN, two tunnels              | $0.05 per tunnel-hour                                             | $73             |
| HA VPN gateway, Cloud Router, peer gateway    | No charge                                                         | $0              |
| Traffic leaving Azure through the tunnels     | $0.087/GB after the first 100 GB a month                          | By usage        |
| Traffic leaving Google Cloud through the tunnels | $0.12/GiB up to 1 TiB a month, then $0.11                      | By usage        |
| Azure DNS Private Resolver endpoint, each     | $180/month, + $2.50/month per forwarding ruleset                  | $180            |
| Cloud DNS forwarding zone                     | $0.20/month + $0.40 per million queries; the inbound policy is free | $0.20         |
| VPN logs                                      | Log Analytics $2.30/GB after 5 GB a month; Cloud Logging $0.50/GiB after 50 GiB | By usage |

The connection itself is about $475 a month before traffic and logging, and
most of that is the Azure gateway. Private DNS in both directions needs an
inbound and an outbound Azure resolver endpoint, which adds about $363; the
Cloud DNS side is under a dollar.

> List prices in US dollars for East US and us-central1 (Iowa), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/) and the
> [Google Cloud pricing calculator](https://cloud.google.com/products/calculator) before you budget.

## Checklist

- [ ] Both networks were readdressed before connecting: no connected range overlaps another.
- [ ] Each tunnel has its own pre-shared key, stored in a secrets manager and nowhere else.
- [ ] Neither side advertises or accepts `0.0.0.0/0`; the admin allowlists were not widened.
- [ ] Both HA VPN tunnels and BGP sessions are established; only expected prefixes are learned.
- [ ] A listening TCP 443 application works over private IPs in both directions.
- [ ] An unauthorized source/port is denied; workloads retain private-only addresses.
- [ ] Private DNS and endpoint authorization work independently of tunnel health.
- [ ] Disable one tunnel at a time during maintenance and verify application recovery.
- [ ] Test large TLS transfers for MTU/MSS issues and confirm logs on both sides.

## Official walkthroughs

- [Google: HA VPN between Google Cloud and Azure](https://docs.cloud.google.com/network-connectivity/docs/vpn/tutorials/create-ha-vpn-connections-google-cloud-azure)
- [Azure: Configure BGP on VPN Gateway](https://learn.microsoft.com/en-us/azure/vpn-gateway/bgp-howto)
- [Azure: VPN Gateway monitoring](https://learn.microsoft.com/en-us/azure/vpn-gateway/monitor-vpn-gateway)
- [Google: Cloud VPN logging and monitoring](https://docs.cloud.google.com/network-connectivity/docs/vpn/how-to/viewing-logs-metrics)
- [Google: DNS forwarding targets and routing](https://docs.cloud.google.com/dns/docs/zones/forwarding-zones)

## Trademarks

AWS is a trademark of Amazon.com, Inc. or its affiliates; Microsoft Azure is a
trademark of the Microsoft group of companies; Google Cloud is a trademark of
Google LLC. This guide is independent reference material and is not endorsed
by any of them.
