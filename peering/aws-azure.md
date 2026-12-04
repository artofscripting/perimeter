# AWS + Azure network peering

Connect an AWS VPC to an Azure VNet using **route-based Site-to-Site VPN,
IKEv2 and BGP**. This is cross-cloud connectivity, not native VPC/VNet peering.
Only the VPN gateways have public IPs; the workloads stay private. The IPsec
tunnels use the public internet as their encrypted transport.

> **Before connecting existing baselines:** every baseline in this repository
> starts at 10.0.0.0/16. You cannot connect overlapping networks. Readdress or
> rebuild the Azure network and its subnets first; changing a diagram, a route
> or an allowlist does not renumber deployed workloads. A baseline not built
> yet can start at another range: set **Network range** under **Your values**
> in the [Azure baseline](../azure/README.md), and this guide follows it.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (consoles)](#doing-it-by-hand-consoles). Two Azure settings
> have no CLI option and are portal steps either way; they are marked.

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

<details>
<summary>Text version of the diagram</summary>

```
 ┌─ AWS VPC  10.0.0.0/16 ─────────────────┐                    ┌─ Azure VNet  10.20.0.0/16 ─────────────┐
 │ [ Private workloads 10.0.1.0/24 ]      │                    │ [ Private workloads 10.20.1.0/24 ]     │
 │    │ logs              ▲               │                    │    │ logs              ▲               │
 │    ▼                   ▼               │  4 IPsec tunnels   │    ▼                   ▼               │
 │ [ CloudWatch     ]  [ Virtual private ]│◀──────────────────▶│ [ Log Analytics  ]  [ Active-active   ]│
 │   VPN, flow, audit    gateway ASN 64512│    IKEv2 + BGP     │   gateway, flow       VPN GW ASN 65515 │
 │                                        │encrypted, internet │                                        │
 └────────────────────────────────────────┘                    └────────────────────────────────────────┘
   Only the gateways have public IPs. No workload does.
```

</details>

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

The commands use these names. The Azure ones match the
[Azure baseline](../azure/README.md); change them if yours differ.

```bash
export AWS_DEFAULT_REGION=us-east-1
LOCATION=eastus; RG=rg-perimeter
VPC_ID=<aws-vpc-id>            # the AWS VPC
VNET=vnet-perimeter            # the Azure VNet, already readdressed

# One pre-shared key per tunnel. AWS accepts 8 to 64 letters, digits, periods
# and underscores, not starting with 0, so each key begins with a letter.
# Store them in a secrets manager; here they exist only as shell variables.
for N in 1 2 3 4; do eval "PSK$N=k$(openssl rand -hex 24)"; done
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
> custom Azure APIPA BGP addresses `169.254.21.2` and `169.254.22.2` to
> instance 0, and `169.254.21.6` and `169.254.22.6` to instance 1, then
> **Save**. The same page shows which public IP belongs to which instance.

## 3. Create the AWS side

One virtual private gateway, one customer gateway per Azure public IP, and one
VPN connection per customer gateway. Each connection has two tunnels, so there
are four in all. Each tunnel gets its inside CIDR from the table, IKEv2, a
single cipher suite and tunnel logging.

```bash
VGW=$(aws ec2 create-vpn-gateway --type ipsec.1 --amazon-side-asn 64512 \
  --query VpnGateway.VpnGatewayId --output text)
aws ec2 attach-vpn-gateway --vpn-gateway-id $VGW --vpc-id $VPC_ID

CGW0=$(aws ec2 create-customer-gateway --type ipsec.1 --ip-address $AZ_IP0 \
  --bgp-asn 65515 --query CustomerGateway.CustomerGatewayId --output text)
CGW1=$(aws ec2 create-customer-gateway --type ipsec.1 --ip-address $AZ_IP1 \
  --bgp-asn 65515 --query CustomerGateway.CustomerGatewayId --output text)

# Tunnel logs go to their own log group, kept 30 days.
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
aws logs create-log-group --log-group-name /perimeter/vpn
aws logs put-retention-policy --log-group-name /perimeter/vpn --retention-in-days 30
LOG_ARN=arn:aws:logs:$AWS_DEFAULT_REGION:$ACCOUNT_ID:log-group:/perimeter/vpn

tunnel() {   # tunnel <inside-cidr> <pre-shared-key>
  cat <<EOF
{ "TunnelInsideCidr": "$1", "PreSharedKey": "$2",
  "IKEVersions": [{"Value": "ikev2"}],
  "Phase1EncryptionAlgorithms": [{"Value": "AES256"}],
  "Phase1IntegrityAlgorithms": [{"Value": "SHA2-256"}],
  "Phase1DHGroupNumbers": [{"Value": 14}],
  "Phase2EncryptionAlgorithms": [{"Value": "AES256"}],
  "Phase2IntegrityAlgorithms": [{"Value": "SHA2-256"}],
  "Phase2DHGroupNumbers": [{"Value": 14}],
  "LogOptions": {"CloudWatchLogOptions": {"LogEnabled": true,
    "LogGroupArn": "$LOG_ARN", "LogOutputFormat": "json"}} }
EOF
}
connection() {   # connection <customer-gateway> <cidr-1> <key-1> <cidr-2> <key-2>
  cat > vpn-options.json <<EOF
{ "StaticRoutesOnly": false,
  "TunnelOptions": [ $(tunnel $2 $3), $(tunnel $4 $5) ] }
EOF
  aws ec2 create-vpn-connection --type ipsec.1 --customer-gateway-id $1 \
    --vpn-gateway-id $VGW --options file://vpn-options.json \
    --query VpnConnection.VpnConnectionId --output text
  rm vpn-options.json          # it holds the keys
}
VPN0=$(connection $CGW0 169.254.21.0/30 $PSK1 169.254.22.0/30 $PSK2)
VPN1=$(connection $CGW1 169.254.21.4/30 $PSK3 169.254.22.4/30 $PSK4)
aws ec2 wait vpn-connection-available --vpn-connection-ids $VPN0 $VPN1

# The outside IP of each tunnel, looked up by its inside CIDR
outside() {   # outside <connection-id> <inside-cidr>
  aws ec2 describe-vpn-connections --vpn-connection-ids $1 --output text \
    --query "VpnConnections[0].Options.TunnelOptions[?TunnelInsideCidr=='$2'].OutsideIpAddress | [0]"
}
AWS_IP1=$(outside $VPN0 169.254.21.0/30); AWS_IP2=$(outside $VPN0 169.254.22.0/30)
AWS_IP3=$(outside $VPN1 169.254.21.4/30); AWS_IP4=$(outside $VPN1 169.254.22.4/30)
```

Whoever runs this needs the log-delivery permissions listed on AWS's
[tunnel logging page](https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-logs.html).
Route-based traffic selectors are not a firewall: restrict application traffic
with routes and workload rules (§5). Never paste real keys into this
repository, screenshots, shell history or logs.

## 4. Finish the Azure connections

One local network gateway and one connection per AWS tunnel, with the same
cipher suite as the AWS side.

```bash
connect() {   # connect <n> <aws-outside-ip> <aws-bgp-address> <pre-shared-key>
  az network local-gateway create -g $RG -n lng-aws-$1 -l $LOCATION \
    --gateway-ip-address $2 --asn 64512 --bgp-peering-address $3
  az network vpn-connection create -g $RG -n cn-aws-$1 -l $LOCATION \
    --vnet-gateway1 vgw-perimeter --local-gateway2 lng-aws-$1 \
    --shared-key "$4" --enable-bgp
  az network vpn-connection ipsec-policy add -g $RG --connection-name cn-aws-$1 \
    --ike-encryption AES256 --ike-integrity SHA256 --dh-group DHGroup14 \
    --ipsec-encryption AES256 --ipsec-integrity SHA256 --pfs-group PFS2048 \
    --sa-lifetime 3600 --sa-max-size 102400000
}
connect 1 $AWS_IP1 169.254.21.1 $PSK1
connect 2 $AWS_IP2 169.254.22.1 $PSK2
connect 3 $AWS_IP3 169.254.21.5 $PSK3
connect 4 $AWS_IP4 169.254.22.5 $PSK4
unset PSK1 PSK2 PSK3 PSK4
```

> **Portal step: each connection's custom BGP address.** This has no CLI
> option either. In each connection's **Configuration**, turn on **Enable
> Custom BGP Addresses** and pick the address from its table row:
> `169.254.21.2` for `cn-aws-1`, `169.254.22.2` for `cn-aws-2`, `169.254.21.6`
> for `cn-aws-3` and `169.254.22.6` for `cn-aws-4`. Do not let all four
> default to the first address. Microsoft's linked walkthrough shows the
> instance-to-tunnel mapping.

There are four configured tunnels for redundancy; an AWS virtual private
gateway selects its egress path and does **not** provide four-way ECMP.

## 5. Restrict routes, workloads and private DNS

```bash
# AWS learns the Azure range on only the route tables that need it
aws ec2 enable-vgw-route-propagation --route-table-id <aws-app-route-table> --gateway-id $VGW

# One narrow application rule each way. The admin allowlist is not touched.
aws ec2 authorize-security-group-ingress --group-id <aws-service-sg> \
  --protocol tcp --port 443 --cidr 10.20.1.0/24
az network nsg rule create -g $RG --nsg-name nsg-app -n allow-aws-app-https \
  --priority 200 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.0.1.0/24 --destination-port-ranges 443

# What each side learned from the other
aws ec2 describe-route-tables --route-table-ids <aws-app-route-table> \
  --query "RouteTables[0].Routes[?GatewayId=='$VGW']"
az network vnet-gateway list-learned-routes -g $RG -n vgw-perimeter -o table
```

- Enable virtual private gateway route propagation on **only the AWS workload
  route tables that need it**. Verify a route for `10.20.0.0/16` points to the
  gateway. Azure workload subnets must learn `10.0.0.0/16` through BGP; check
  effective routes and any UDRs or firewall appliances that override them.
- Do not advertise or accept an internet default route (`0.0.0.0/0`). Review
  learned prefixes before enabling workload access. This connection is not a
  transit service for other VPCs/VNets; native peering is not automatically
  transitive.
- Keep the known-office/admin allowlist intact. The **separate application
  rules** above allow TCP 443 from `10.20.1.0/24` to the required AWS service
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

The AWS half of the DNS forwarding is an outbound endpoint plus one forward
rule per Azure private zone. Create an inbound endpoint the same way, with
`--direction INBOUND`, for Azure to query. The Azure half (DNS Private
Resolver, its endpoints and a forwarding ruleset) is in
[Microsoft's resolver quickstart](https://learn.microsoft.com/en-us/azure/dns/dns-private-resolver-get-started-portal).

```bash
OUT_EP=$(aws route53resolver create-resolver-endpoint --name perimeter-to-azure \
  --creator-request-id perimeter-out-1 --direction OUTBOUND \
  --security-group-ids <resolver-sg> \
  --ip-addresses SubnetId=<subnet-a> SubnetId=<subnet-b> \
  --query ResolverEndpoint.Id --output text)
RULE=$(aws route53resolver create-resolver-rule --name azure-private-names \
  --creator-request-id perimeter-rule-1 --rule-type FORWARD \
  --domain-name <azure-private-zone> --resolver-endpoint-id $OUT_EP \
  --target-ips "Ip=<azure-resolver-inbound-ip>" \
  --query ResolverRule.Id --output text)
aws route53resolver associate-resolver-rule --resolver-rule-id $RULE --vpc-id $VPC_ID
```

## 6. Enable logging and verify

The AWS tunnel logs were switched on with the connections in §3. Send the
Azure gateway's diagnostics to the baseline workspace:

```bash
GW_ID=$(az network vnet-gateway show -g $RG -n vgw-perimeter --query id -o tsv)
LAW_ID=$(az monitor log-analytics workspace show -g $RG -n log-perimeter --query id -o tsv)
az monitor diagnostic-settings create --name perimeter-vpn-logs \
  --resource "$GW_ID" --workspace "$LAW_ID" \
  --logs '[{"category":"GatewayDiagnosticLog","enabled":true},{"category":"TunnelDiagnosticLog","enabled":true},{"category":"RouteDiagnosticLog","enabled":true},{"category":"IKEDiagnosticLog","enabled":true}]'
```

1. Keep **AWS Site-to-Site VPN tunnel logs** on for every tunnel, in a
   CloudWatch log group that retains 30 days or your policy's required period.
   Keep the baseline VPC flow logs and CloudTrail enabled.
2. Keep the Azure VPN Gateway **Diagnostic settings** pointed at the baseline
   Log Analytics workspace, with the gateway, tunnel, route and IKE
   categories. Retain 30 days or your policy's required period. Keep Azure
   Activity Log export and VNet flow logs enabled.
3. Confirm log delivery on both sides, restrict log readers, and alarm on
   tunnel loss, BGP loss and unexpected learned prefixes. Gateway hours,
   tunnel hours, data transfer, resolver endpoints and logs have costs.

```bash
# All four tunnels should report UP, each with routes accepted
aws ec2 describe-vpn-connections --vpn-connection-ids $VPN0 $VPN1 --output table \
  --query 'VpnConnections[].VgwTelemetry[].[OutsideIpAddress,Status,AcceptedRouteCount]'
for N in 1 2 3 4; do
  az network vpn-connection show -g $RG -n cn-aws-$N --query connectionStatus -o tsv
done
az network vnet-gateway list-bgp-peer-status -g $RG -n vgw-perimeter -o table
az network vnet-gateway list-learned-routes -g $RG -n vgw-perimeter -o table
aws logs filter-log-events --log-group-name /perimeter/vpn --limit 10
```

Work through the [checklist](#checklist) before calling the connection done.

## 7. Teardown

Remove the added application rules and DNS forwarding first, then the
connections, then the gateways. Delete gateways, public IPs and resolver
endpoints **only if this connection owns them**. Keep shared baselines,
allowlists and required audit logs.

```bash
# The application rules and the learned routes
az network nsg rule delete -g $RG --nsg-name nsg-app -n allow-aws-app-https
aws ec2 revoke-security-group-ingress --group-id <aws-service-sg> \
  --protocol tcp --port 443 --cidr 10.20.1.0/24
aws ec2 disable-vgw-route-propagation --route-table-id <aws-app-route-table> --gateway-id $VGW

# Azure: connections and local network gateways, then the gateway and its addresses
for N in 1 2 3 4; do
  az network vpn-connection delete -g $RG -n cn-aws-$N
  az network local-gateway delete -g $RG -n lng-aws-$N
done
az monitor diagnostic-settings delete --name perimeter-vpn-logs --resource "$GW_ID"
az network vnet-gateway delete -g $RG -n vgw-perimeter
az network public-ip delete -g $RG -n pip-vpn-0
az network public-ip delete -g $RG -n pip-vpn-1
az network vnet subnet delete -g $RG --vnet-name $VNET -n GatewaySubnet

# AWS: connections, customer gateways, then the virtual private gateway
aws ec2 delete-vpn-connection --vpn-connection-id $VPN0
aws ec2 delete-vpn-connection --vpn-connection-id $VPN1
aws ec2 wait vpn-connection-deleted --vpn-connection-ids $VPN0 $VPN1
aws ec2 delete-customer-gateway --customer-gateway-id $CGW0
aws ec2 delete-customer-gateway --customer-gateway-id $CGW1
aws ec2 detach-vpn-gateway --vpn-gateway-id $VGW --vpc-id $VPC_ID
aws ec2 delete-vpn-gateway --vpn-gateway-id $VGW
```

The `/perimeter/vpn` log group stays until you delete it. Keep it for as long
as your retention decision requires.

## Doing it by hand (consoles)

### A. The Azure gateway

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

### B. The AWS side

5. In **VPC > Virtual private gateways**, create a gateway with Amazon-side
   ASN `64512` and attach it to the target VPC.
6. In **Customer gateways**, create two gateways, one for each Azure public IP.
   Set routing to **Dynamic**, peer ASN `65515`, and type **ipsec.1**.
7. In **Site-to-Site VPN connections**, create one connection per customer
   gateway, both targeting the virtual private gateway with **Dynamic (BGP)**
   routing. Each connection creates two tunnels.
8. Set each tunnel's inside CIDR from the table. Use **IKEv2** and a strong,
   distinct pre-shared key per tunnel, stored in a secrets manager. Never paste
   real keys into this repository, screenshots, shell history or logs.
9. Match the IPsec policy on both ends. One compatible example is Phase 1
   AES256 / SHA256 / DH14 and Phase 2 AES256 / SHA256 / PFS14; verify current
   SKU support.
10. Under **Tunnel details ▸ Edit**, enable **tunnel activity logs** to a
    CloudWatch log group with 30-day retention.
11. Download the AWS tunnel configurations securely. Record all four **outside
    IPs**, inside BGP addresses and keys. These are configuration material,
    not files to commit.

### C. The Azure connections

12. Create **four Local network gateways**, one per AWS tunnel outside IP.
    Set each peer ASN to `64512` and its BGP peer address to the AWS address in
    the corresponding table row.
13. Create one **Site-to-site (IPsec)** connection per local network gateway.
    Enable BGP, select IKEv2, and use that tunnel's key and matching IPsec policy.
14. On each connection, explicitly select the **custom BGP address** from its
    table row and the matching Azure gateway instance. Do not let all four
    connections default to the first custom APIPA address.
15. Follow the instance-to-tunnel mapping in Microsoft's linked walkthrough.

### D. Routes, rules, DNS and logs

16. **VPC ▸ Route tables ▸** the workload route table **▸ Route propagation** →
    enable propagation for the virtual private gateway.
17. Add the two application rules from [§5](#5-restrict-routes-workloads-and-private-dns):
    one inbound rule on the AWS service's **security group**, one on the Azure
    **network security group** `nsg-app`.
18. Set up DNS forwarding in **Route 53 ▸ Resolver** and **DNS private
    resolvers**, following the bullets in §5.
19. **vgw-perimeter ▸ Monitoring ▸ Diagnostic settings ▸ Add** → the gateway,
    tunnel, route and IKE log categories, sent to `log-perimeter`.

### E. Teardown

20. Delete in the order of [§7](#7-teardown): the rules and DNS forwarding, the
    four Azure connections and local network gateways, the Azure gateway and
    its two public IPs, then the two AWS VPN connections, the customer
    gateways and the virtual private gateway.

## What it costs

| Component                                     | List price                                                        | About per month |
| --------------------------------------------- | ----------------------------------------------------------------- | --------------- |
| AWS Site-to-Site VPN, two connections         | $0.05 per connection-hour                                         | $73             |
| AWS virtual private gateway, customer gateways | No charge                                                         | $0              |
| Azure VPN Gateway, VpnGw2AZ                   | $0.54/hour, with the first 10 site-to-site tunnels included       | $394.20         |
| Azure VPN Gateway, VpnGw1AZ instead           | $0.21/hour, lower throughput                                      | $153.30         |
| Azure Standard public IP, two                 | $0.005/hour each                                                  | $7.30           |
| Traffic leaving AWS through the tunnels       | $0.09/GB after the first 100 GB a month                           | By usage        |
| Traffic leaving Azure through the tunnels     | $0.087/GB after the first 100 GB a month                          | By usage        |
| Route 53 Resolver endpoint, each              | $0.125/hour per address, two addresses minimum, + $0.40 per million queries | $182.50 |
| Azure DNS Private Resolver endpoint, each     | $180/month, + $2.50/month per forwarding ruleset                  | $180            |
| VPN logs                                      | CloudWatch Logs $0.50/GB; Log Analytics $2.30/GB after 5 GB a month | By usage      |

The connection itself is about $475 a month before traffic and logging, and
most of that is the Azure gateway. Private DNS in both directions needs an
inbound and an outbound endpoint on each side, which adds about $728.
Forwarding one way only halves that.

> List prices in US dollars for US East (N. Virginia) and East US, checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [AWS Pricing Calculator](https://calculator.aws/) and the
> [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/) before you budget.

## Checklist

- [ ] The Azure network was readdressed before connecting: no connected range overlaps another.
- [ ] Each tunnel has its own pre-shared key, stored in a secrets manager and nowhere else.
- [ ] Neither side advertises or accepts `0.0.0.0/0`; the admin allowlists were not widened.
- [ ] All four tunnels and their BGP sessions are configured; learned prefixes match the plan.
- [ ] Test TCP 443 in **both directions** between private test workloads with a listening service.
- [ ] An unauthorized port/source is denied; workloads still have no public IPs.
- [ ] Private DNS returns the remote private endpoint address and the service is authorized.
- [ ] In a maintenance window, disable one tunnel at a time and verify application traffic recovers.
- [ ] Check MTU/MSS if small requests work but larger TLS transfers fail; gateway logs arrive on both sides.

## Official walkthroughs

- [Microsoft: BGP-enabled Azure to AWS connection](https://learn.microsoft.com/en-us/azure/vpn-gateway/vpn-gateway-howto-aws-bgp)
- [AWS: Site-to-Site VPN setup](https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html)
- [AWS: VPN tunnel logging](https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-logs.html)
- [Azure: VPN Gateway monitoring](https://learn.microsoft.com/en-us/azure/vpn-gateway/monitor-vpn-gateway)

## Trademarks

AWS is a trademark of Amazon.com, Inc. or its affiliates; Microsoft Azure is a
trademark of the Microsoft group of companies; Google Cloud is a trademark of
Google LLC. This guide is independent reference material and is not endorsed
by any of them.
