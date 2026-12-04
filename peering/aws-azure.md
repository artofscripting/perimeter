# AWS + Azure network peering

Connect an AWS VPC to an Azure VNet using **route-based Site-to-Site VPN,
IKEv2 and BGP**. This is cross-cloud connectivity, not native VPC/VNet peering.
Only the VPN gateways have public IPs; the workloads stay private. The IPsec
tunnels use the public internet as their encrypted transport.

> **Before connecting existing baselines:** every baseline in this repository
> starts at `10.0.0.0/16`. You cannot connect overlapping networks. Readdress or
> rebuild the Azure network and its subnets first; changing a diagram, a route
> or an allowlist does not renumber deployed workloads.

## Connection diagram

```mermaid
flowchart LR
  subgraph aws["AWS VPC: 10.0.0.0/16"]
    a["Private workloads: 10.0.1.0/24"] <--> ag["Virtual private gateway: ASN 64512"]
    a --> al["CloudWatch: VPN, flow and audit logs"]
  end
  ag <-->|"4 configured IPsec tunnels: IKEv2 + BGP"| zg
  subgraph azure["Azure VNet: 10.20.0.0/16"]
    zg["Active-active VPN Gateway: ASN 65515"] <--> z["Private workloads: 10.20.1.0/24"]
    z --> zl["Log Analytics: gateway, flow and audit logs"]
  end
```

## 1. Plan addresses and permissions

| Setting | AWS | Azure |
| --- | --- | --- |
| Network | `10.0.0.0/16` | `10.20.0.0/16` |
| Workload subnet | `10.0.1.0/24` | `10.20.1.0/24` |
| Gateway subnet | Managed virtual private gateway | `GatewaySubnet`: `10.20.255.0/27` |
| BGP ASN | `64512` | `65515` |
| Public endpoints | Four AWS tunnel outside IPs | Two VPN Gateway public IPs |

Use network-administration permissions scoped to these networks and permission
to configure their logging. Check **all** connected ranges, including edge
networks, container/service ranges and office VPNs, for overlap. Reserve the
ASNs and BGP addresses before making changes.

| AWS connection / tunnel | Inside CIDR | AWS BGP address | Azure custom BGP address |
| --- | --- | --- | --- |
| Connection 0 / tunnel 1 | `169.254.21.0/30` | `169.254.21.1` | `169.254.21.2` |
| Connection 0 / tunnel 2 | `169.254.22.0/30` | `169.254.22.1` | `169.254.22.2` |
| Connection 1 / tunnel 1 | `169.254.21.4/30` | `169.254.21.5` | `169.254.21.6` |
| Connection 1 / tunnel 2 | `169.254.22.4/30` | `169.254.22.5` | `169.254.22.6` |

Azure custom APIPA BGP addresses must be in `169.254.21.*` or
`169.254.22.*`. These /30 ranges must be unused across the connected gateways.

## 2. Create the Azure gateway

1. In **Virtual networks**, select the non-overlapping VNet. Add a subnet named
   exactly **GatewaySubnet**, using `10.20.255.0/27`. Do not attach an NSG or a
   default-route UDR to this subnet.
2. In **Virtual network gateways**, create a **VPN**, **Route-based** gateway.
   Choose a supported non-Basic SKU, such as **VpnGw2AZ**, using the region's
   supported availability-zone settings and two **Standard, static** public IPs.
3. Enable **active-active** and **BGP**, with ASN `65515`.
4. Configure instance 0 custom APIPA addresses `169.254.21.2` and
   `169.254.22.2`, and instance 1 addresses `169.254.21.6` and `169.254.22.6`.
   Record both gateway public IPs.

## 3. Create the AWS side

1. In **VPC > Virtual private gateways**, create a gateway with Amazon-side
   ASN `64512` and attach it to the target VPC.
2. In **Customer gateways**, create two gateways, one for each Azure public IP.
   Set routing to **Dynamic**, peer ASN `65515`, and type **ipsec.1**.
3. In **Site-to-Site VPN connections**, create one connection per customer
   gateway, both targeting the virtual private gateway with **Dynamic (BGP)**
   routing. Each connection creates two tunnels.
4. Set each tunnel's inside CIDR from the table. Use **IKEv2** and a strong,
   distinct pre-shared key per tunnel, stored in a secrets manager. Never paste
   real keys into this repository, screenshots, shell history or logs.
5. Match the IPsec policy on both ends. One compatible example is Phase 1
   AES256 / SHA256 / DH14 and Phase 2 AES256 / SHA256 / PFS14; verify current
   SKU support. Route-based traffic selectors are not a firewall: restrict
   application traffic with routes and workload rules.
6. Download the AWS tunnel configurations securely. Record all four **outside
   IPs**, inside BGP addresses and keys. These are configuration material,
   not files to commit.

## 4. Finish the Azure connections

1. Create **four Local network gateways**, one per AWS tunnel outside IP.
   Set each peer ASN to `64512` and its BGP peer address to the AWS address in
   the corresponding table row.
2. Create one **Site-to-site (IPsec)** connection per local network gateway.
   Enable BGP, select IKEv2, and use that tunnel's key and matching IPsec policy.
3. On each connection, explicitly select the **custom BGP address** from its
   table row and the matching Azure gateway instance. Do not let all four
   connections default to the first custom APIPA address.
4. Follow the instance-to-tunnel mapping in Microsoft's linked walkthrough.
   There are four configured tunnels for redundancy; an AWS virtual private
   gateway selects its egress path and does **not** provide four-way ECMP.

## 5. Restrict routes, workloads and private DNS

- Enable virtual private gateway route propagation on **only the AWS workload
  route tables that need it**. Verify a route for `10.20.0.0/16` points to the
  gateway. Azure workload subnets must learn `10.0.0.0/16` through BGP; check
  effective routes and any UDRs or firewall appliances that override them.
- Do not advertise or accept an internet default route (`0.0.0.0/0`). Review
  learned prefixes before enabling workload access. This connection is not a
  transit service for other VPCs/VNets; native peering is not automatically
  transitive.
- Keep the known-office/admin allowlist intact. Add a **separate application
  rule**, for example TCP 443 from `10.20.1.0/24` to the required AWS service
  and from `10.0.1.0/24` to the required Azure service. Scope security groups,
  NSGs, NACL return paths and Ubuntu `ufw` consistently. Do not add a remote
  VPC/VNet wholesale to an administrative allowlist.
- Private DNS does not cross the VPN automatically. For remote private names,
  deploy **Route 53 Resolver inbound/outbound endpoints** and **Azure DNS
  Private Resolver**, link the required private zones, and configure
  suffix-specific forwarding in both directions. Allow TCP/UDP 53 only
  between resolver IPs; do not forward public DNS wholesale.
- Reaching a private endpoint still requires service-side access policies and
  DNS configuration. This VPN does not bypass IAM, identity-provider access
  controls or the provider's control-plane restrictions.

## 6. Enable logging and verify

1. Enable **AWS Site-to-Site VPN tunnel logs** for every tunnel to a
   CloudWatch log group; retain 30 days or your policy's required period.
   Keep the baseline VPC flow logs and CloudTrail enabled.
2. Add Azure VPN Gateway **Diagnostic settings** to the baseline Log Analytics
   workspace: gateway, tunnel, route and IKE diagnostic categories available
   on the gateway. Retain 30 days or your policy's required period. Keep
   Azure Activity Log export and VNet flow logs enabled.
3. Confirm log delivery on both sides, restrict log readers, and alarm on
   tunnel loss, BGP loss and unexpected learned prefixes. Gateway hours,
   tunnel hours, data transfer, resolver endpoints and logs have costs.

```bash
# Inspect all tunnel states; substitute your actual resource IDs.
aws ec2 describe-vpn-connections --vpn-connection-ids <vpn-connection-0> <vpn-connection-1>
az network vpn-connection show --resource-group <resource-group> --name <connection-name>
az network vnet-gateway list-learned-routes --resource-group <resource-group> --name <gateway-name>
```

- [ ] All four tunnels and their BGP sessions are configured; learned prefixes match the plan.
- [ ] Test TCP 443 in **both directions** between private test workloads with a listening service.
- [ ] An unauthorized port/source is denied; workloads still have no public IPs.
- [ ] Private DNS returns the remote private endpoint address and the service is authorized.
- [ ] In a maintenance window, disable one tunnel at a time and verify application traffic recovers.
- [ ] Check MTU/MSS if small requests work but larger TLS transfers fail; gateway logs arrive on both sides.

## 7. Teardown

Remove the added application rules and DNS forwarding, withdraw the remote
routes, then delete the four Azure connections and local network gateways and
the two AWS VPN connections and customer gateways. Delete/detach gateways,
dedicated public IPs and resolver endpoints **only if this connection owns
them**. Keep shared baselines, allowlists and required audit logs.

## Official walkthroughs

- [Microsoft: BGP-enabled Azure to AWS connection](https://learn.microsoft.com/en-us/azure/vpn-gateway/vpn-gateway-howto-aws-bgp)
- [AWS: Site-to-Site VPN setup](https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html)
- [AWS: VPN tunnel logging](https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-logs.html)
- [Azure: VPN Gateway monitoring](https://learn.microsoft.com/en-us/azure/vpn-gateway/monitor-vpn-gateway)
