# AWS + Google Cloud network peering

Connect an AWS VPC to a Google Cloud VPC with **Site-to-Site VPN, HA VPN,
IKEv2 and BGP**. This is not native VPC peering. Workloads retain private IPs;
the gateways use public IPs for encrypted IPsec transport over the internet.

> **Before connecting existing baselines:** both start at `10.0.0.0/16`.
> Readdress or rebuild the Google Cloud network and its subnets first. Changing
> the diagram, routes or an allowlist does not renumber existing resources.
> Check edge, service and office networks too.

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

## 2. Create Google Cloud's gateway and router

1. In **VPC network**, select the custom-mode VPC and its non-overlapping
   subnet. Use global dynamic routing if remote routes must reach subnets in
   other regions; otherwise explicitly plan regional route visibility.
2. In **Cloud Routers**, create a router in the VPN region, attached to this
   VPC, with ASN `64514`. Use **custom advertisements** for only the required
   local subnet ranges, initially `10.40.1.0/24`; do not advertise a default.
3. In **Hybrid Connectivity > VPN**, create an **HA VPN gateway** in that same
   region and VPC. Record its interface 0 and interface 1 public IPs.

## 3. Create the AWS gateways and connections

1. Create an AWS **virtual private gateway**, Amazon-side ASN `64512`, and
   attach it to the VPC.
2. Create two **customer gateways**, one per Google HA VPN interface public IP,
   each with peer ASN `64514` and type **ipsec.1**.
3. Create two **Site-to-Site VPN connections**, each with dynamic BGP routing
   to the virtual private gateway and one of the customer gateways. Each
   connection supplies two tunnels, for **four tunnels total**.
4. Set the inside CIDRs from the table. Set **IKEv2 only**. Select **one**
   compatible Phase 1 and Phase 2 cipher suite, not AWS's entire default
   transform set: large IKE proposals can fragment, and Cloud VPN does not
   support fragmented IKE packets. For example, verify AES256 / SHA256 / DH14
   and AES256 / SHA256 / PFS14 against both providers' current support.
5. Generate a strong, distinct pre-shared key per tunnel and store it securely.
   Download the configurations securely; record the four outside IPs and BGP
   addresses. Do not commit keys/configuration downloads or expose them in
   screenshots, shell history or logs.

## 4. Add all four HA VPN tunnels and BGP sessions

1. In Google Cloud, create an **external peer VPN gateway** with
   **four interfaces**. Interface 0 is AWS connection 0 / tunnel 1, interface 1
   is connection 0 / tunnel 2, interface 2 is connection 1 / tunnel 1, and
   interface 3 is connection 1 / tunnel 2. Enter each AWS outside IP exactly.
2. Create four HA VPN tunnels using IKEv2 and the matching pre-shared keys:
   HA VPN interface **0** connects to external peer interfaces **0 and 1**;
   HA VPN interface **1** connects to external peer interfaces **2 and 3**.
3. Attach each tunnel to the Cloud Router. Add a router interface with its
   Cloud Router IP and /30 mask from the table, then a BGP peer using the
   corresponding AWS IP and peer ASN `64512`.
4. Verify all four BGP sessions. Four configured tunnels provide redundant
   paths, not four-way load balancing through an AWS virtual private gateway.
   For AWS-side ECMP or hub-and-spoke transit, use a separately designed
   **Transit Gateway** topology, not an assumption that this VGW forwards
   traffic between other networks.

## 5. Limit routes, firewall rules and DNS

- Enable VGW propagation on the required AWS workload route tables and confirm
  the Google workload prefix `10.40.1.0/24` is learned via the gateway.
  Check Cloud Router's learned AWS prefixes and their regional/global
  visibility. Account for policy routes or inspection appliances on both ends.
- Do not advertise or accept `0.0.0.0/0`. Limit advertised and imported prefixes
  with the supported route controls; verify the effective routes. No automatic
  transit through native VPC peering is provided.
- Add **separate application rules**, for example TCP 443 from `10.40.1.0/24`
  to the required AWS workload, and from `10.0.1.0/24` to the required Google
  workload. Scope AWS security groups/NACLs, Google firewall policy targets and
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

## 6. Log, test and monitor

1. Enable AWS **VPN tunnel logs** on all four tunnels to CloudWatch with
   30-day retention or your policy's required period. Retain VPC flow logs
   and CloudTrail from the baseline.
2. Verify **Cloud VPN logs and metrics** and Cloud Router BGP status in Google
   Cloud. Route VPN logs to the baseline log bucket with 30-day retention or
   your policy's required period. Enable firewall-rule logging on the new
   allow/deny rules and retain subnet VPC Flow Logs and audit logs.
3. Confirm delivery and limit log-reader permissions. Alert on tunnel/BGP loss
   and unexpected routes. Budget for gateway/tunnel hours, data transfer,
   DNS resolvers and log ingestion.

```bash
aws ec2 describe-vpn-connections --vpn-connection-ids <vpn-connection-0> <vpn-connection-1>
gcloud compute vpn-tunnels list --filter="region:<vpn-region>"
gcloud compute routers get-status <router-name> --region=<vpn-region> --project=<project-id>
```

- [ ] Four tunnels and four BGP sessions are established; only expected prefixes are learned.
- [ ] Test a listening TCP 443 service over private IPs in both directions.
- [ ] An unauthorized source/port is denied and no workload acquires a public IP.
- [ ] Private DNS resolves and endpoint/service authorization is verified separately.
- [ ] Disable one tunnel at a time in a maintenance window and verify application recovery.
- [ ] Test large TLS transfers for MTU/MSS issues and confirm logs on both sides.

## 7. Teardown

Remove the application rules and DNS forwarding, withdraw advertisements and
remote routes, then remove the four Google BGP peers/interfaces and VPN tunnels.
Delete the external peer gateway and both AWS VPN connections and customer
gateways. Delete routers, HA/VGW gateways and resolver endpoints only if
dedicated to this connection. Preserve shared baselines and required logs.

## Official walkthroughs

- [Google: HA VPN between Google Cloud and AWS](https://docs.cloud.google.com/network-connectivity/docs/vpn/tutorials/create-ha-vpn-connections-google-cloud-aws)
- [AWS: VPN routing options and path selection](https://docs.aws.amazon.com/vpn/latest/s2svpn/VPNRoutingTypes.html)
- [Google: Cloud VPN logging and monitoring](https://docs.cloud.google.com/network-connectivity/docs/vpn/how-to/viewing-logs-metrics)
- [Google: DNS forwarding targets and routing](https://docs.cloud.google.com/dns/docs/zones/forwarding-zones)
