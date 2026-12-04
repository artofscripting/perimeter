# AWS + Google Cloud network peering

Connect an AWS VPC to a Google Cloud VPC with **Site-to-Site VPN, HA VPN,
IKEv2 and BGP**. This is not native VPC peering. Workloads retain private IPs;
the gateways use public IPs for encrypted IPsec transport over the internet.

> **Before connecting existing baselines:** both start at 10.0.0.0/16.
> Readdress or rebuild the Google Cloud network and its subnets first. Changing
> the diagram, routes or an allowlist does not renumber existing resources.
> Check edge, service and office networks too. A baseline not built yet can
> start at another range: set **Network range** under **Your values** in the
> [Google Cloud baseline](../gcp/README.md), and this guide follows it.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (consoles)](#doing-it-by-hand-consoles).

## Connection diagram

```mermaid
flowchart LR
  subgraph aws["AWS VPC: 10.0.0.0/16"]
    a["Private workloads: 10.0.1.0/24"] <--> ag["Virtual private gateway: ASN 64512"]
    a --> al["CloudWatch: VPN, flow and audit logs"]
  end
  ag <-->|"4 configured IPsec tunnels: IKEv2 + BGP"| gg
  subgraph gcp["Google Cloud VPC: 10.40.0.0/16"]
    gg["HA VPN + Cloud Router: ASN 64514"] <--> g["Private workloads: 10.40.1.0/24"]
    g --> gl["Cloud Logging: VPN, firewall, flow and audit logs"]
  end
```

<details>
<summary>Text version of the diagram</summary>

```
 ┌─ AWS VPC  10.0.0.0/16 ─────────────────┐                    ┌─ Google Cloud VPC  10.40.0.0/16 ───────┐
 │ [ Private workloads 10.0.1.0/24 ]      │                    │ [ Private workloads 10.40.1.0/24 ]     │
 │    │ logs              ▲               │                    │    │ logs              ▲               │
 │    ▼                   ▼               │  4 IPsec tunnels   │    ▼                   ▼               │
 │ [ CloudWatch     ]  [ Virtual private ]│◀──────────────────▶│ [ Cloud Logging  ]  [ HA VPN + Router ]│
 │   VPN, flow, audit    gateway ASN 64512│    IKEv2 + BGP     │   VPN, firewall       ASN 64514        │
 │                                        │encrypted, internet │                                        │
 └────────────────────────────────────────┘                    └────────────────────────────────────────┘
   Only the gateways have public IPs. No workload does.
```

</details>

## 1. Plan the connection

| Setting | AWS | Google Cloud |
| --- | --- | --- |
| Workload network range | `10.0.0.0/16` VPC | Reserve `10.40.0.0/16` for VPC subnets |
| Workload subnet | `10.0.1.0/24` | `10.40.1.0/24` |
| BGP ASN | `64512` | `64514` |
| Public endpoints | Four tunnel outside IPs | Two HA VPN interface IPs |

A Google Cloud VPC has no enclosing CIDR of its own; `10.40.0.0/16` is the
reserved address plan, not a network-creation argument. Use a custom-mode VPC.
Use scoped network-administration permissions and permission to configure logs.
Reserve non-overlapping network, service and container ranges and unique BGP
inside /30s across all connected Cloud Routers.

| AWS connection / tunnel | Inside CIDR | AWS BGP address | Cloud Router BGP address |
| --- | --- | --- | --- |
| Connection 0 / tunnel 1 | `169.254.10.0/30` | `169.254.10.1` | `169.254.10.2` |
| Connection 0 / tunnel 2 | `169.254.10.4/30` | `169.254.10.5` | `169.254.10.6` |
| Connection 1 / tunnel 1 | `169.254.11.0/30` | `169.254.11.1` | `169.254.11.2` |
| Connection 1 / tunnel 2 | `169.254.11.4/30` | `169.254.11.5` | `169.254.11.6` |

The commands use these names. The Google Cloud ones match the
[Google Cloud baseline](../gcp/README.md); change them if yours differ.

```bash
export AWS_DEFAULT_REGION=us-east-1
export PROJECT=perimeter-prod REGION=us-central1
gcloud config set project $PROJECT
VPC_ID=<aws-vpc-id>            # the AWS VPC
NETWORK=net-perimeter          # the Google Cloud VPC, already readdressed

# One pre-shared key per tunnel. AWS accepts 8 to 64 letters, digits, periods
# and underscores, not starting with 0, so each key begins with a letter.
# Store them in a secrets manager; here they exist only as shell variables.
for N in 1 2 3 4; do eval "PSK$N=k$(openssl rand -hex 24)"; done
```

## 2. Create Google Cloud's gateway and router

The Cloud Router advertises only the workload subnet, never a default route.

```bash
gcloud compute routers create cr-vpn --network $NETWORK --region $REGION \
  --asn 64514 --advertisement-mode custom --set-advertisement-ranges 10.40.1.0/24
gcloud compute vpn-gateways create vpn-perimeter --network $NETWORK --region $REGION

GCP_IP0=$(gcloud compute vpn-gateways describe vpn-perimeter --region $REGION \
  --format='value(vpnInterfaces[0].ipAddress)')
GCP_IP1=$(gcloud compute vpn-gateways describe vpn-perimeter --region $REGION \
  --format='value(vpnInterfaces[1].ipAddress)')
```

Use global dynamic routing if remote routes must reach subnets in other
regions (`gcloud compute networks update $NETWORK --bgp-routing-mode global`);
otherwise plan regional route visibility explicitly.

## 3. Create the AWS gateways and connections

One virtual private gateway, one customer gateway per Google interface IP, and
one VPN connection per customer gateway: **four tunnels in all**. Each tunnel
is limited to IKEv2 and **one** cipher suite rather than AWS's whole default
set: large IKE proposals can fragment, and Cloud VPN does not support
fragmented IKE packets.

```bash
VGW=$(aws ec2 create-vpn-gateway --type ipsec.1 --amazon-side-asn 64512 \
  --query VpnGateway.VpnGatewayId --output text)
aws ec2 attach-vpn-gateway --vpn-gateway-id $VGW --vpc-id $VPC_ID

CGW0=$(aws ec2 create-customer-gateway --type ipsec.1 --ip-address $GCP_IP0 \
  --bgp-asn 64514 --query CustomerGateway.CustomerGatewayId --output text)
CGW1=$(aws ec2 create-customer-gateway --type ipsec.1 --ip-address $GCP_IP1 \
  --bgp-asn 64514 --query CustomerGateway.CustomerGatewayId --output text)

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
VPN0=$(connection $CGW0 169.254.10.0/30 $PSK1 169.254.10.4/30 $PSK2)
VPN1=$(connection $CGW1 169.254.11.0/30 $PSK3 169.254.11.4/30 $PSK4)
aws ec2 wait vpn-connection-available --vpn-connection-ids $VPN0 $VPN1

# The outside IP of each tunnel, looked up by its inside CIDR
outside() {   # outside <connection-id> <inside-cidr>
  aws ec2 describe-vpn-connections --vpn-connection-ids $1 --output text \
    --query "VpnConnections[0].Options.TunnelOptions[?TunnelInsideCidr=='$2'].OutsideIpAddress | [0]"
}
AWS_IP1=$(outside $VPN0 169.254.10.0/30); AWS_IP2=$(outside $VPN0 169.254.10.4/30)
AWS_IP3=$(outside $VPN1 169.254.11.0/30); AWS_IP4=$(outside $VPN1 169.254.11.4/30)
```

Whoever runs this needs the log-delivery permissions listed on AWS's
[tunnel logging page](https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-logs.html).
Do not commit keys or configuration downloads, or expose them in screenshots,
shell history or logs.

## 4. Add all four HA VPN tunnels and BGP sessions

The external peer gateway lists the four AWS outside IPs as interfaces 0 to 3.
HA VPN interface **0** connects to peer interfaces **0 and 1** (AWS connection
0); HA VPN interface **1** connects to peer interfaces **2 and 3** (connection
1). The cipher flags pin the same suite as the AWS side; their values are
case-sensitive and cannot be changed after the tunnel is created.

```bash
gcloud compute external-vpn-gateways create peer-aws \
  --interfaces 0=$AWS_IP1,1=$AWS_IP2,2=$AWS_IP3,3=$AWS_IP4

tunnel() {   # tunnel <n> <peer-interface> <ha-vpn-interface> <key> <router-ip> <aws-bgp-ip>
  gcloud compute vpn-tunnels create tun-aws-$1 --region $REGION \
    --vpn-gateway vpn-perimeter --interface $3 \
    --peer-external-gateway peer-aws --peer-external-gateway-interface $2 \
    --ike-version 2 --shared-secret "$4" --router cr-vpn \
    --phase1-encryption AES-CBC-256 --phase1-integrity HMAC-SHA2-256-128 \
    --phase1-prf PRF-HMAC-SHA2-256 --phase1-dh Group-14 \
    --phase2-encryption AES-CBC-256 --phase2-integrity HMAC-SHA2-256-128 \
    --phase2-pfs Group-14
  gcloud compute routers add-interface cr-vpn --region $REGION \
    --interface-name if-aws-$1 --vpn-tunnel tun-aws-$1 --ip-address $5 --mask-length 30
  gcloud compute routers add-bgp-peer cr-vpn --region $REGION \
    --peer-name aws-$1 --interface if-aws-$1 --peer-ip-address $6 --peer-asn 64512
}
tunnel 1 0 0 $PSK1 169.254.10.2 169.254.10.1
tunnel 2 1 0 $PSK2 169.254.10.6 169.254.10.5
tunnel 3 2 1 $PSK3 169.254.11.2 169.254.11.1
tunnel 4 3 1 $PSK4 169.254.11.6 169.254.11.5
unset PSK1 PSK2 PSK3 PSK4
```

The accepted cipher names are in Google's
[supported IKE ciphers](https://docs.cloud.google.com/network-connectivity/docs/vpn/concepts/supported-ike-ciphers)
list. Four configured tunnels provide redundant paths, not four-way load
balancing through an AWS virtual private gateway. For AWS-side ECMP or
hub-and-spoke transit, use a separately designed **Transit Gateway** topology,
not an assumption that this VGW forwards traffic between other networks.

## 5. Limit routes, firewall rules and DNS

```bash
# AWS learns the Google range on only the route tables that need it
aws ec2 enable-vgw-route-propagation --route-table-id <aws-app-route-table> --gateway-id $VGW

# One narrow application rule each way. The admin allowlist is not touched.
aws ec2 authorize-security-group-ingress --group-id <aws-service-sg> \
  --protocol tcp --port 443 --cidr 10.40.1.0/24
gcloud compute firewall-rules create allow-aws-app-https \
  --network=$NETWORK --direction=INGRESS --action=ALLOW --rules=tcp:443 \
  --source-ranges=10.0.1.0/24 --target-tags=perimeter --priority=900 --enable-logging
# The baseline denies all egress, so calls towards AWS need their own allow.
gcloud compute firewall-rules create allow-egress-aws-app \
  --network=$NETWORK --direction=EGRESS --action=ALLOW --rules=tcp:443 \
  --destination-ranges=10.0.1.0/24 --target-tags=perimeter --priority=900 --enable-logging
```

- Enable VGW propagation on the required AWS workload route tables and confirm
  the Google workload prefix `10.40.1.0/24` is learned via the gateway.
  Check Cloud Router's learned AWS prefixes and their regional/global
  visibility. Account for policy routes or inspection appliances on both ends.
- Do not advertise or accept `0.0.0.0/0`. Limit advertised and imported prefixes
  with the supported route controls; verify the effective routes. No automatic
  transit through native VPC peering is provided.
- The **separate application rules** above allow TCP 443 from `10.40.1.0/24`
  to the required AWS workload, and from `10.0.1.0/24` to the required Google
  workload. Scope AWS security groups/NACLs, Google firewall targets and
  Ubuntu `ufw`, including return traffic. Do not replace the known-network
  admin allowlist or allow all private ranges.
- For private DNS across clouds, deploy Route 53 Resolver inbound/outbound
  endpoints and **Cloud DNS inbound forwarding plus outbound forwarding
  zones** for the relevant suffixes. Plan routes to resolver IPs; Cloud DNS
  outbound forwarding also needs a return route for its documented
  `35.199.192.0/19` source range. Follow Google's forwarding-target routing
  requirements, allowing TCP/UDP 53 only for the actual resolver paths.
- The VPN alone does not make Private Service Access or Private Service
  Connect endpoints reachable. Check each service's hybrid-access support,
  endpoint settings, DNS, export of service ranges, authorization and VPC
  Service Controls ingress/egress policy. Keep managed services private.

DNS forwarding in both directions: an inbound policy and a forwarding zone in
Cloud DNS, an inbound and an outbound endpoint with a forward rule in Route 53
Resolver. The Cloud Router also advertises Google's forwarding source range so
AWS can answer it.

```bash
# Google Cloud: accept queries from AWS, and forward AWS private names to AWS
gcloud dns policies create inbound-from-aws --networks=$NETWORK \
  --description="Inbound forwarding for the AWS connection" --enable-inbound-forwarding
gcloud compute addresses list --filter='purpose = "DNS_RESOLVER"' \
  --format='csv(address, region, subnetwork)'          # the inbound entry points
gcloud dns managed-zones create fwd-aws --dns-name=<aws-private-zone>. \
  --description="Forward AWS private names" --visibility=private --networks=$NETWORK \
  --forwarding-targets=<route53-inbound-ip-1>,<route53-inbound-ip-2>
gcloud compute routers update cr-vpn --region $REGION \
  --add-advertisement-ranges 35.199.192.0/19

# AWS: forward Google private names to the Cloud DNS entry point
OUT_EP=$(aws route53resolver create-resolver-endpoint --name perimeter-to-gcp \
  --creator-request-id perimeter-out-1 --direction OUTBOUND \
  --security-group-ids <resolver-sg> \
  --ip-addresses SubnetId=<subnet-a> SubnetId=<subnet-b> \
  --query ResolverEndpoint.Id --output text)
RULE=$(aws route53resolver create-resolver-rule --name gcp-private-names \
  --creator-request-id perimeter-rule-1 --rule-type FORWARD \
  --domain-name <gcp-private-zone> --resolver-endpoint-id $OUT_EP \
  --target-ips "Ip=<cloud-dns-inbound-ip>" \
  --query ResolverRule.Id --output text)
aws route53resolver associate-resolver-rule --resolver-rule-id $RULE --vpc-id $VPC_ID
```

Create the Route 53 inbound endpoint the same way as the outbound one, with
`--direction INBOUND`; its two addresses are the forwarding targets above.

## 6. Log, test and monitor

The AWS tunnel logs were switched on with the connections in §3, and the two
firewall rules in §5 log their decisions. Cloud VPN writes its own logs without
being asked; route them to the baseline bucket so they are kept with the rest:

```bash
gcloud logging sinks create perimeter-vpn-logs \
  "logging.googleapis.com/projects/$PROJECT/locations/$REGION/buckets/perimeter-logs" \
  --log-filter='resource.type="vpn_gateway" OR resource.type="gce_router"'
```

1. Keep AWS **VPN tunnel logs** on for all four tunnels, in CloudWatch with
   30-day retention or your policy's required period. Retain VPC flow logs
   and CloudTrail from the baseline.
2. Verify **Cloud VPN logs and metrics** and Cloud Router BGP status in Google
   Cloud. The sink above routes VPN logs to the baseline log bucket, with
   30-day retention or your policy's required period. Keep firewall-rule
   logging on the new allow rules and retain subnet VPC Flow Logs and audit
   logs.
3. Confirm delivery and limit log-reader permissions. Alert on tunnel/BGP loss
   and unexpected routes. Budget for gateway/tunnel hours, data transfer,
   DNS resolvers and log ingestion.

```bash
# All four tunnels should report UP / ESTABLISHED, each with routes learned
aws ec2 describe-vpn-connections --vpn-connection-ids $VPN0 $VPN1 --output table \
  --query 'VpnConnections[].VgwTelemetry[].[OutsideIpAddress,Status,AcceptedRouteCount]'
gcloud compute vpn-tunnels list --filter="region:$REGION" \
  --format='table(name,status,detailedStatus)'
gcloud compute routers get-status cr-vpn --region=$REGION
aws logs filter-log-events --log-group-name /perimeter/vpn --limit 10
```

Work through the [checklist](#checklist) before calling the connection done.

## 7. Teardown

Remove the application rules and DNS forwarding first, then the tunnels, then
the gateways. Delete routers, gateways and resolver endpoints only if they are
dedicated to this connection. Preserve shared baselines and required logs.

```bash
# The application rules, DNS forwarding and the learned routes
gcloud compute firewall-rules delete allow-aws-app-https allow-egress-aws-app -q
aws ec2 revoke-security-group-ingress --group-id <aws-service-sg> \
  --protocol tcp --port 443 --cidr 10.40.1.0/24
aws ec2 disable-vgw-route-propagation --route-table-id <aws-app-route-table> --gateway-id $VGW
gcloud dns managed-zones delete fwd-aws -q
gcloud dns policies update inbound-from-aws --networks=""
gcloud dns policies delete inbound-from-aws -q
gcloud logging sinks delete perimeter-vpn-logs -q

# Google Cloud: BGP peers and interfaces, tunnels, then the gateways and router
for N in 1 2 3 4; do
  gcloud compute routers remove-bgp-peer cr-vpn --region $REGION --peer-name aws-$N
  gcloud compute routers remove-interface cr-vpn --region $REGION --interface-name if-aws-$N
  gcloud compute vpn-tunnels delete tun-aws-$N --region $REGION -q
done
gcloud compute external-vpn-gateways delete peer-aws -q
gcloud compute vpn-gateways delete vpn-perimeter --region $REGION -q
gcloud compute routers delete cr-vpn --region $REGION -q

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

### A. Google Cloud's gateway and router

1. In **VPC network**, select the custom-mode VPC and its non-overlapping
   subnet. Use global dynamic routing if remote routes must reach subnets in
   other regions; otherwise explicitly plan regional route visibility.
2. In **Cloud Routers**, create a router in the VPN region, attached to this
   VPC, with ASN `64514`. Use **custom advertisements** for only the required
   local subnet ranges, initially `10.40.1.0/24`; do not advertise a default.
3. In **Hybrid Connectivity > VPN**, create an **HA VPN gateway** in that same
   region and VPC. Record its interface 0 and interface 1 public IPs.

### B. The AWS gateways and connections

4. Create an AWS **virtual private gateway**, Amazon-side ASN `64512`, and
   attach it to the VPC.
5. Create two **customer gateways**, one per Google HA VPN interface public IP,
   each with peer ASN `64514` and type **ipsec.1**.
6. Create two **Site-to-Site VPN connections**, each with dynamic BGP routing
   to the virtual private gateway and one of the customer gateways. Each
   connection supplies two tunnels, for **four tunnels total**.
7. Set the inside CIDRs from the table. Set **IKEv2 only**. Select **one**
   compatible Phase 1 and Phase 2 cipher suite, not AWS's entire default
   transform set. For example, verify AES256 / SHA256 / DH14 and
   AES256 / SHA256 / PFS14 against both providers' current support.
8. Generate a strong, distinct pre-shared key per tunnel and store it securely.
   Under **Tunnel details ▸ Edit**, enable **tunnel activity logs** to a
   CloudWatch log group with 30-day retention. Download the configurations
   securely; record the four outside IPs and BGP addresses.

### C. The HA VPN tunnels and BGP sessions

9. In Google Cloud, create an **external peer VPN gateway** with
   **four interfaces**. Interface 0 is AWS connection 0 / tunnel 1, interface 1
   is connection 0 / tunnel 2, interface 2 is connection 1 / tunnel 1, and
   interface 3 is connection 1 / tunnel 2. Enter each AWS outside IP exactly.
10. Create four HA VPN tunnels using IKEv2 and the matching pre-shared keys:
    HA VPN interface **0** connects to external peer interfaces **0 and 1**;
    HA VPN interface **1** connects to external peer interfaces **2 and 3**.
11. Attach each tunnel to the Cloud Router. Add a router interface with its
    Cloud Router IP and /30 mask from the table, then a BGP peer using the
    corresponding AWS IP and peer ASN `64512`.
12. Verify all four BGP sessions.

### D. Routes, rules, DNS and logs

13. **VPC ▸ Route tables ▸** the workload route table **▸ Route propagation** →
    enable propagation for the virtual private gateway.
14. Add the application rules from [§5](#5-limit-routes-firewall-rules-and-dns):
    one inbound rule on the AWS service's **security group**; in Google Cloud
    **VPC network ▸ Firewall**, one ingress and one egress rule for target tag
    `perimeter`, with **Logs: On**.
15. Set up DNS forwarding in **Route 53 ▸ Resolver** and **Cloud DNS** (a
    forwarding zone and an inbound server policy), following the bullets in §5.
16. **Logging ▸ Log Router ▸ Create sink** → the filter from
    [§6](#6-log-test-and-monitor), destination the `perimeter-logs` bucket.

### E. Teardown

17. Delete in the order of [§7](#7-teardown): the rules and DNS forwarding, the
    four Google BGP sessions and tunnels, the external peer gateway, HA VPN
    gateway and Cloud Router, then the two AWS VPN connections, the customer
    gateways and the virtual private gateway.

## What it costs

| Component                                     | List price                                                        | About per month |
| --------------------------------------------- | ----------------------------------------------------------------- | --------------- |
| AWS Site-to-Site VPN, two connections         | $0.05 per connection-hour                                         | $73             |
| AWS virtual private gateway, customer gateways | No charge                                                         | $0              |
| Google Cloud HA VPN, four tunnels             | $0.05 per tunnel-hour                                             | $146            |
| HA VPN gateway, Cloud Router, peer gateway    | No charge                                                         | $0              |
| Traffic leaving AWS through the tunnels       | $0.09/GB after the first 100 GB a month                           | By usage        |
| Traffic leaving Google Cloud through the tunnels | $0.12/GiB up to 1 TiB a month, then $0.11                      | By usage        |
| Route 53 Resolver endpoint, each              | $0.125/hour per address, two addresses minimum, + $0.40 per million queries | $182.50 |
| Cloud DNS forwarding zone                     | $0.20/month + $0.40 per million queries; the inbound policy is free | $0.20         |
| VPN logs                                      | CloudWatch Logs $0.50/GB; Cloud Logging $0.50/GiB after 50 GiB a month | By usage   |

The connection itself is about $219 a month before traffic and logging.
Private DNS in both directions needs an inbound and an outbound Route 53
Resolver endpoint, which adds about $365; the Cloud DNS side is under a dollar.

> List prices in US dollars for US East (N. Virginia) and us-central1 (Iowa), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [AWS Pricing Calculator](https://calculator.aws/) and the
> [Google Cloud pricing calculator](https://cloud.google.com/products/calculator) before you budget.

## Checklist

- [ ] The Google Cloud network was readdressed before connecting: no connected range overlaps another.
- [ ] Each tunnel has its own pre-shared key, stored in a secrets manager and nowhere else.
- [ ] Neither side advertises or accepts `0.0.0.0/0`; the admin allowlists were not widened.
- [ ] Four tunnels and four BGP sessions are established; only expected prefixes are learned.
- [ ] Test a listening TCP 443 service over private IPs in both directions.
- [ ] An unauthorized source/port is denied and no workload acquires a public IP.
- [ ] Private DNS resolves and endpoint/service authorization is verified separately.
- [ ] Disable one tunnel at a time in a maintenance window and verify application recovery.
- [ ] Test large TLS transfers for MTU/MSS issues and confirm logs on both sides.

## Official walkthroughs

- [Google: HA VPN between Google Cloud and AWS](https://docs.cloud.google.com/network-connectivity/docs/vpn/tutorials/create-ha-vpn-connections-google-cloud-aws)
- [AWS: VPN routing options and path selection](https://docs.aws.amazon.com/vpn/latest/s2svpn/VPNRoutingTypes.html)
- [Google: Cloud VPN logging and monitoring](https://docs.cloud.google.com/network-connectivity/docs/vpn/how-to/viewing-logs-metrics)
- [Google: DNS forwarding targets and routing](https://docs.cloud.google.com/dns/docs/zones/forwarding-zones)

## Trademarks

AWS is a trademark of Amazon.com, Inc. or its affiliates; Microsoft Azure is a
trademark of the Microsoft group of companies; Google Cloud is a trademark of
Google LLC. This guide is independent reference material and is not endorsed
by any of them.
