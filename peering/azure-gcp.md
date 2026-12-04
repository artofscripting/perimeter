# Azure + Google Cloud network peering

Connect an Azure VNet to a Google Cloud VPC using an **active-active VPN
Gateway, HA VPN, IKEv2 and BGP**. This is cross-cloud Site-to-Site VPN, not
native VNet/VPC peering. Workloads remain private; the VPN gateways use public
IPs for encrypted IPsec transport over the internet.

> **Before connecting existing baselines:** both use `10.0.0.0/16`. Readdress
> or rebuild the networks/subnets to use a non-overlapping plan first. The
> examples below reserve `10.20.0.0/16` for Azure and `10.40.0.0/16` for Google
> Cloud. Editing a route, an allowlist or the diagram does not renumber resources.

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

## 2. Create the Azure gateway

1. Add **GatewaySubnet**, `10.20.255.0/27`, to the selected non-overlapping
   VNet. Do not attach an NSG or a default-route UDR to the gateway subnet.
2. Create a **VPN**, **Route-based** virtual network gateway using a supported
   non-Basic SKU, such as **VpnGw2AZ**, and the region's supported zone
   settings. Allocate two **Standard, static** public IPs.
3. Enable **active-active** and **BGP**, ASN `65515`. Set custom APIPA address
   `169.254.21.1` on instance 0 and `169.254.22.1` on instance 1.
4. Record the two public IPs and their instance mapping.

## 3. Create Google Cloud's HA VPN

1. Create a **Cloud Router** in the selected VPC and VPN region, ASN `64514`.
   Use custom advertisements for required local subnet ranges, initially
   `10.40.1.0/24`, not `0.0.0.0/0`. Choose global dynamic routing if learned
   routes must be visible to subnets outside this region.
2. Create an **HA VPN gateway** in the same VPC and region. Record interface
   0 and interface 1 public IPs.
3. Create an **external peer VPN gateway** with **two interfaces**, containing
   Azure instance 0 and instance 1 public IPs respectively.
4. Create two HA VPN tunnels: Google interface **0** to Azure peer interface
   **0**, and Google interface **1** to Azure peer interface **1**. Use
   **IKEv2** and a distinct, strong pre-shared key per tunnel.
5. Attach each tunnel to the Cloud Router. For tunnel 0, create a router
   interface `169.254.21.2/30` and BGP peer `169.254.21.1`, ASN `65515`.
   For tunnel 1, use router interface `169.254.22.2/30` and peer
   `169.254.22.1`, ASN `65515`.

## 4. Finish the Azure connections

1. Create two **Local network gateways**, pointing to the two Google HA VPN
   public IPs. Enable BGP with peer ASN `64514` and respective Google BGP
   addresses `169.254.21.2` and `169.254.22.2`.
2. Create two **Site-to-site (IPsec)** connections using these local network
   gateways, with BGP enabled and each tunnel's matching pre-shared key.
3. Map each connection to its corresponding custom Azure APIPA address
   (`169.254.21.1` or `169.254.22.1`) and instance, following the official
   interoperability walkthrough. Do not reuse the first custom address for
   both connections.
4. Match IKEv2/IPsec policies on both sides. One compatible example is Phase 1
   AES256 / SHA256 / DH14 and Phase 2 AES256 / SHA256 / PFS14; check current
   gateway support. Store keys securely, never in the repository, screenshots,
   shell history or logs.
5. This design uses **two Google HA VPN tunnels**, one on each interface,
   unlike AWS's four-tunnel mapping. Availability depends on both providers'
   complete topology, configuration and service terms, not just tunnel count.

## 5. Restrict routes, application access and DNS

- Verify Azure workload effective routes learn `10.40.1.0/24` from BGP and
  Cloud Router learns the expected Azure prefixes. Check regional/global
  route visibility, route propagation and any UDRs or inspection appliances.
- Do not advertise or accept an internet default route. Review advertised and
  learned prefixes and apply supported route controls. Neither native VNet
  peering nor VPC peering makes this connection automatically transitive.
- Keep the office/admin allowlist separate. For example, add TCP 443 from
  `10.40.1.0/24` to only the required Azure workload and from `10.20.1.0/24`
  to only the required Google workload. Apply narrow NSG, Google firewall
  policy and Ubuntu `ufw` rules, including return paths. Do not open all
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

## 6. Enable logs and verify

1. Enable Azure VPN Gateway **Diagnostic settings** to Log Analytics for the
   available gateway, tunnel, route and IKE diagnostic categories. Retain
   30 days or your policy's period. Keep baseline Activity Log export and
   VNet flow logs enabled.
2. Verify Google **Cloud VPN logs/metrics** and Cloud Router BGP status.
   Route VPN logs to the baseline log bucket with 30-day retention or your
   policy's period; enable firewall logging for the new rules and retain
   VPC Flow Logs and audit logs.
3. Confirm delivery and restrict log readers. Alert on tunnel/BGP loss and
   unexpected routes. Budget for gateways, tunnel hours, data transfer, DNS
   resolvers and logs.

```bash
az network vpn-connection show --resource-group <resource-group> --name <connection-name>
az network vnet-gateway list-learned-routes --resource-group <resource-group> --name <gateway-name>
gcloud compute vpn-tunnels list --filter="region:<vpn-region>"
gcloud compute routers get-status <router-name> --region=<vpn-region> --project=<project-id>
```

- [ ] Both HA VPN tunnels and BGP sessions are established; only expected prefixes are learned.
- [ ] A listening TCP 443 application works over private IPs in both directions.
- [ ] An unauthorized source/port is denied; workloads retain private-only addresses.
- [ ] Private DNS and endpoint authorization work independently of tunnel health.
- [ ] Disable one tunnel at a time during maintenance and verify application recovery.
- [ ] Test large TLS transfers for MTU/MSS issues and confirm logs on both sides.

## 7. Teardown

Remove added application rules, DNS forwarding and remote route advertisements.
Delete the two Azure connections and local network gateways, Google BGP
peers/interfaces and tunnels, then the external peer gateway. Delete gateways,
Cloud Router, dedicated public IPs and resolver endpoints only if owned by this
connection. Keep shared baselines, allowlists and required audit logs.

## Official walkthroughs

- [Google: HA VPN between Google Cloud and Azure](https://docs.cloud.google.com/network-connectivity/docs/vpn/tutorials/create-ha-vpn-connections-google-cloud-azure)
- [Azure: Configure BGP on VPN Gateway](https://learn.microsoft.com/en-us/azure/vpn-gateway/bgp-howto)
- [Azure: VPN Gateway monitoring](https://learn.microsoft.com/en-us/azure/vpn-gateway/monitor-vpn-gateway)
- [Google: Cloud VPN logging and monitoring](https://docs.cloud.google.com/network-connectivity/docs/vpn/how-to/viewing-logs-metrics)
- [Google: DNS forwarding targets and routing](https://docs.cloud.google.com/dns/docs/zones/forwarding-zones)
