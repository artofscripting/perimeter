<img src="logo.svg" alt="Amazon Web Services" height="52">

# AWS — Public Edge (Web Gateway + WAF + Firewall)

This guide **extends the [Private baseline](README.md)**. The baseline keeps every
asset private and admits only a known IP allowlist. Real products, though, often
need to serve the *public* internet — sometimes behind a login. This adds a
dedicated **edge VPC** in front of the private app VPC so you can expose an app
safely:

- A **web gateway** — an internet-facing **Application Load Balancer (ALB)** — is
  the only thing that accepts public requests.
- A **WAF** — **AWS WAF** with managed rule groups + rate limiting — filters those
  requests, fronted by **CloudFront** (CDN + TLS + global edge).
- A **network firewall** — **AWS Network Firewall** — inspects what enters and
  leaves the edge VPC, with a domain allowlist for anything that calls out
  from it.
- The **app itself stays private** in the baseline VPC with **no public IP**; only
  the ALB can reach it, and the ALB only accepts traffic CloudFront sends.

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (web console)](#doing-it-by-hand-web-console).
>
> **Prefer infrastructure as code?** The same build is a Terraform module: see
> [Build it with Terraform](#build-it-with-terraform).

---

## Reference architecture

```mermaid
flowchart TB
  users["Public users"] -->|HTTPS| cdn["CloudFront: CDN and TLS<br/>AWS WAF: managed rules and rate limit"]
  subgraph edge["Edge VPC: 10.1.0.0/16"]
    alb["Internet-facing ALB<br/>Optional OIDC / Cognito authentication"]
    firewall["AWS Network Firewall<br/>Inspects edge VPC traffic"]
    nat["NAT gateway"]
    firewall --> nat
  end
  subgraph private["Private baseline VPC: 10.0.0.0/16"]
    subgraph appnet["App subnet: 10.0.1.0/24"]
      app["ECS Fargate / EC2<br/>No public IP; ALB security group only"]
      ubuntu["Secure Ubuntu 24.04<br/>Session Manager; CloudWatch agent"]
    end
    subgraph datanet["Endpoint / data subnet: 10.0.2.0/24"]
      endpoints["VPC endpoints<br/>PrivateLink and private DNS"]
      services["RDS, S3, Secrets Manager<br/>Private only"]
    end
    app --> endpoints
    ubuntu -->|Agent logs| endpoints
    endpoints --> services
  end
  cdn -->|CloudFront origin restrictions| alb
  alb -->|VPC peering| app
  nat --> internet["Internet"]
  known["Known networks: HQ, VPN, admins"] --> admin["Managed prefix list<br/>Baseline allowlist"]
  admin -->|Admin access| app
  endpoints -->|Logs| logs["CloudWatch Logs<br/>Ubuntu syslog, VPC flow logs, CloudTrail"]
```

<details>
<summary>Text version of the diagram</summary>

```
  Public users
      │  HTTPS
      ▼
 ┌─────────────────────────┐
 │ CloudFront (CDN + TLS)   │  ◀── AWS WAF web ACL (managed rules + rate limit)
 └───────────┬─────────────┘
             │  origin fetch, secret header + CloudFront prefix list only
             ▼
 ┌───────────────────────────────── Edge VPC  10.1.0.0/16 ──────────────────────────┐
 │  Public subnets 10.1.0.0/24, 10.1.1.0/24                                           │
 │    [ Internet-facing ALB ]  (optional OIDC/Cognito auth at the listener)           │
 │  Firewall subnet 10.1.2.0/24    [ AWS Network Firewall ]  inspects edge traffic     │
 └───────────────────────────────┬──────────────────────────────────────────────────┘
                                 │  VPC peering (or Transit Gateway)
                                 ▼
 ┌───────────────────────────── Private App VPC  10.0.0.0/16  (baseline) ────────────┐
 │  [ App: ECS Fargate / EC2 ]  no public IP, SG accepts 443 from the ALB SG only      │
 │  Private endpoints → RDS / S3 / Secrets Manager   ·   admin via IP allowlist        │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder     | Example          | Meaning                                  |
| --------------- | ---------------- | ---------------------------------------- |
| `REGION`        | `us-east-1`      | Target region                            |
| `APP_VPC_ID`    | `vpc-0aaa…`      | The baseline (private) VPC                |
| `10.1.0.0/16`   | —                | Edge VPC CIDR (must not overlap the app) |
| `app.example.com` | —              | Public hostname                          |
| `CERT_ARN`      | `arn:aws:acm:…`  | ACM certificate for the hostname         |

```bash
export AWS_DEFAULT_REGION=us-east-1
```

---

## 1. Create the edge VPC

A separate VPC with public subnets (for the ALB, across two AZs), firewall
subnets (for Network Firewall endpoints).

```bash
EDGE_VPC=$(aws ec2 create-vpc --cidr-block 10.1.0.0/16 \
  --tag-specifications 'ResourceType=vpc,Tags=[{Key=Name,Value=perimeter-edge}]' \
  --query 'Vpc.VpcId' --output text)
aws ec2 modify-vpc-attribute --vpc-id "$EDGE_VPC" --enable-dns-support '{"Value":true}'
aws ec2 modify-vpc-attribute --vpc-id "$EDGE_VPC" --enable-dns-hostnames '{"Value":true}'

PUB_A=$(aws ec2 create-subnet --vpc-id "$EDGE_VPC" --cidr-block 10.1.0.0/24 \
  --availability-zone ${AWS_DEFAULT_REGION}a --query 'Subnet.SubnetId' --output text)
PUB_B=$(aws ec2 create-subnet --vpc-id "$EDGE_VPC" --cidr-block 10.1.1.0/24 \
  --availability-zone ${AWS_DEFAULT_REGION}b --query 'Subnet.SubnetId' --output text)
FW_A=$(aws ec2 create-subnet --vpc-id "$EDGE_VPC" --cidr-block 10.1.2.0/24 \
  --availability-zone ${AWS_DEFAULT_REGION}a --query 'Subnet.SubnetId' --output text)

IGW=$(aws ec2 create-internet-gateway --query 'InternetGateway.InternetGatewayId' --output text)
aws ec2 attach-internet-gateway --vpc-id "$EDGE_VPC" --internet-gateway-id "$IGW"
```

> Routing with Network Firewall is *order-sensitive*: the IGW ingress route and
> the public-subnet default route both point at the firewall endpoint so traffic
> is inspected in both directions. See §5; if you skip Network Firewall, the
> public subnets route `0.0.0.0/0 → IGW` directly.

---

## 2. Peer the edge VPC to the private app VPC

```bash
PCX=$(aws ec2 create-vpc-peering-connection --vpc-id "$EDGE_VPC" \
  --peer-vpc-id "$APP_VPC_ID" --query 'VpcPeeringConnection.VpcPeeringConnectionId' --output text)
aws ec2 accept-vpc-peering-connection --vpc-peering-connection-id "$PCX"

# Add routes BOTH ways (edge route tables → 10.0.0.0/16 via PCX; app private-rt → 10.1.0.0/16 via PCX)
aws ec2 create-route --route-table-id <edge-public-rt> --destination-cidr-block 10.0.0.0/16 --vpc-peering-connection-id "$PCX"
aws ec2 create-route --route-table-id <app-private-rt> --destination-cidr-block 10.1.0.0/16 --vpc-peering-connection-id "$PCX"
```

> For more than two VPCs, or shared inspection, replace peering with a **Transit
> Gateway** and route everything through a central inspection VPC. Peering is the
> simplest correct choice for one edge + one app VPC.

---

## 3. The web gateway (Application Load Balancer)

Internet-facing ALB in the two public subnets. Its target group points at the
app by **IP** (the targets live in the peered app VPC).

```bash
# SG: ALB accepts 443 from the world (CloudFront narrows this further in §6)
ALB_SG=$(aws ec2 create-security-group --group-name edge-alb-sg --vpc-id "$EDGE_VPC" \
  --description "public ALB" --query 'GroupId' --output text)
aws ec2 authorize-security-group-ingress --group-id "$ALB_SG" --protocol tcp --port 443 --cidr 0.0.0.0/0

ALB_ARN=$(aws elbv2 create-load-balancer --name perimeter-alb --type application \
  --scheme internet-facing --subnets "$PUB_A" "$PUB_B" --security-groups "$ALB_SG" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)

TG_ARN=$(aws elbv2 create-target-group --name perimeter-tg --protocol HTTPS --port 443 \
  --vpc-id "$EDGE_VPC" --target-type ip --health-check-path /healthz \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
# Register the app's PRIVATE IP (in the app VPC, reachable over peering).
# AvailabilityZone=all is required for an address outside the target group's VPC.
aws elbv2 register-targets --target-group-arn "$TG_ARN" \
  --targets Id=10.0.1.10,AvailabilityZone=all

aws elbv2 create-listener --load-balancer-arn "$ALB_ARN" --protocol HTTPS --port 443 \
  --certificates CertificateArn=$CERT_ARN --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06 \
  --default-actions Type=forward,TargetGroupArn=$TG_ARN
```

In the **app VPC**, lock the app security group so it accepts 443 **only from the
ALB SG** (not from the world):

```bash
aws ec2 authorize-security-group-ingress --group-id <app-workload-sg> \
  --protocol tcp --port 443 --source-group "$ALB_SG"
```

---

## 4. The WAF (AWS WAF web ACL)

A web ACL with AWS **managed rule groups** plus a **rate-based rule**. Attach it
to CloudFront (global scope, §6) and/or regionally to the ALB. CloudFront
placement is recommended so bad traffic is dropped at the edge.

```bash
cat > waf.json <<'JSON'
{
  "Name": "perimeter-waf",
  "Scope": "CLOUDFRONT",
  "DefaultAction": {"Allow": {}},
  "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "perimeterWaf"},
  "Rules": [
    {"Name": "AWSCommon", "Priority": 1, "OverrideAction": {"None": {}},
     "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesCommonRuleSet"}},
     "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "common"}},
    {"Name": "AWSBadInputs", "Priority": 2, "OverrideAction": {"None": {}},
     "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesKnownBadInputsRuleSet"}},
     "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "bad"}},
    {"Name": "IPRep", "Priority": 3, "OverrideAction": {"None": {}},
     "Statement": {"ManagedRuleGroupStatement": {"VendorName": "AWS", "Name": "AWSManagedRulesAmazonIpReputationList"}},
     "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "iprep"}},
    {"Name": "RateLimit", "Priority": 4, "Action": {"Block": {}},
     "Statement": {"RateBasedStatement": {"Limit": 2000, "AggregateKeyType": "IP"}},
     "VisibilityConfig": {"SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "rate"}}
  ]
}
JSON
# CLOUDFRONT-scope WAF must be created in us-east-1
aws wafv2 create-web-acl --region us-east-1 --cli-input-json file://waf.json
```

Start managed rules in **count** mode, watch the sampled requests / CloudWatch
metrics for false positives, then switch to block. Add managed groups for your
stack (SQLi, Linux/Windows, PHP, Bot Control) as needed.

---

## 5. The network firewall

**AWS Network Firewall** gives the edge VPC stateful inspection and a domain
allowlist. Everything that enters or leaves the edge VPC passes the firewall
endpoint, and anything in it that calls out may reach only approved domains.

```bash
# 1) A rule group that allows outbound connections only to approved domains
aws network-firewall create-rule-group --rule-group-name egress-allow --type STATEFUL --capacity 100 \
  --rule-group '{"RulesSource":{"RulesSourceList":{"TargetTypes":["TLS_SNI","HTTP_HOST"],
    "Targets":["api.stripe.com",".amazonaws.com"],"GeneratedRulesType":"ALLOWLIST"}}}'
# 2) A policy referencing it, 3) a firewall in the firewall subnet, then
#    point the edge route tables at the firewall endpoint (both directions).
```

Then wire the routing so traffic is inspected both ways. This is the AWS
"distributed" inspection pattern:

- **Internet gateway route table** (an edge association): each public subnet
  range, `10.1.0.0/24` and `10.1.1.0/24` → the firewall endpoint.
- **Public subnets**: `0.0.0.0/0` → the firewall endpoint.
- **Firewall subnet**: `0.0.0.0/0` → the internet gateway.

If something in the edge VPC needs a NAT gateway, put it in a public subnet so
its traffic is inspected too. The firewall subnet itself routes straight to
the internet gateway: sending it through a NAT gateway would rewrite the load
balancer's replies and break them.

> **What this does not do: filter the app's own outbound traffic.** AWS does
> not carry internet-bound traffic across a VPC peering connection, so a
> workload in the baseline VPC cannot send its egress to a firewall or NAT
> gateway in the edge VPC. The baseline app has no internet egress at all,
> which is the safest setting. If it must call external APIs, replace the
> peering with a **Transit Gateway** and route the app VPC's default route
> through an inspection VPC, or put a Network Firewall and NAT gateway in the
> app VPC itself.

> Simpler alternative: skip Network Firewall and route the public subnets to
> the internet gateway. You still have the ALB + WAF in front, and the app
> still has no way out.

---

## 6. CDN at the edge + lock the origin (recommended)

Put **CloudFront** in front: global TLS termination, caching, and the attach
point for the WAF. Then make sure the ALB only honors requests that came through
CloudFront.

```bash
# Create the distribution with Origin = the ALB DNS name, attach the WAF web ACL,
# and inject a secret header CloudFront -> origin:
#   Origins.CustomHeaders:  X-Edge-Secret: <random>
#   WebACLId: <the CLOUDFRONT web ACL arn>
#   ViewerCertificate: ACM cert for app.example.com (in us-east-1)
aws cloudfront create-distribution --distribution-config file://cf.json
```

Lock the origin two ways:
1. **Secret header** — an ALB listener rule returns `403` unless
   `X-Edge-Secret` matches; only CloudFront knows it.
2. **CloudFront prefix list** — replace the ALB SG's `0.0.0.0/0` rule with the
   AWS-managed prefix list `com.amazonaws.global.cloudfront.origin-facing`, so
   only CloudFront IP ranges can reach the ALB:

```bash
CF_PL=$(aws ec2 describe-managed-prefix-lists \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text)
aws ec2 revoke-security-group-ingress --group-id "$ALB_SG" --protocol tcp --port 443 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --group-id "$ALB_SG" \
  --ip-permissions IpProtocol=tcp,FromPort=443,ToPort=443,PrefixListIds="[{PrefixListId=$CF_PL}]"
```

Point Route 53 at CloudFront with an alias record for `app.example.com`.

---

## Recommended pattern for hosting a public app

For most teams the cleanest, most secure, lowest-ops stack is:

```
Route 53  →  CloudFront (+ AWS WAF)  →  ALB (edge VPC)  →  ECS Fargate (app VPC, private)
                                                          →  RDS / ElastiCache (private, endpoints)
```

- **Compute: ECS Fargate** in the private app VPC — no servers to patch, scales on
  demand, no public IP. (EKS if you're already on Kubernetes; Lambda + API
  Gateway for event/API workloads; **AWS App Runner** if you want the platform to
  manage the ALB/scaling for you.)
- **TLS** with **ACM** certificates (free, auto-renew) on CloudFront and the ALB.
- **State** in **RDS**/**Aurora** and **ElastiCache**, private, reached over the
  endpoints from the baseline.
- **Secrets/config** in **Secrets Manager** / **SSM Parameter Store** over
  PrivateLink.
- **Autoscaling** on the Fargate service; **CloudFront** absorbs spikes and caches
  static assets.
- **Observability**: ALB + WAF logs to CloudWatch/S3; enable CloudFront logs.

This keeps the attack surface to exactly one managed, WAF-protected, CDN-fronted
entry point while every stateful/private component stays in the locked-down
baseline VPC.

---

## Public apps that need authentication

Put authentication **at the edge**, before traffic reaches your app, so the app
never sees an unauthenticated request. Pick by audience:

### A. Human-facing app, offload login at the ALB (recommended)
The ALB can authenticate users itself with an **OIDC** IdP or **Amazon Cognito**
before forwarding. Zero auth code in the app; it receives signed identity
headers.

```bash
# Listener rule: authenticate via Cognito, then forward
aws elbv2 create-rule --listener-arn <https-listener> --priority 10 \
  --conditions Field=path-pattern,Values='/*' \
  --actions \
   Type=authenticate-cognito,AuthenticateCognitoConfig='{UserPoolArn=<pool-arn>,UserPoolClientId=<client-id>,UserPoolDomain=<domain>}',Order=1 \
   Type=forward,TargetGroupArn=$TG_ARN,Order=2
```
Use `authenticate-oidc` instead to plug in Okta, Entra ID, Auth0, Google, etc.
The example below signs users in with Okta; pick your IdP under **Your values**
to fill in its endpoints, then complete the `<…>` parts. Register
`https://app.example.com/oauth2/idpresponse` as the redirect URI in the IdP.

```bash
# Sign-in IdP: Okta. The file holds the client secret; it is deleted at the end.
cat > oidc-actions.json <<EOF
[
  { "Type": "authenticate-oidc", "Order": 1,
    "AuthenticateOidcConfig": {
      "Issuer": "https://<your-org>.okta.com/oauth2/default",
      "AuthorizationEndpoint": "https://<your-org>.okta.com/oauth2/default/v1/authorize",
      "TokenEndpoint": "https://<your-org>.okta.com/oauth2/default/v1/token",
      "UserInfoEndpoint": "https://<your-org>.okta.com/oauth2/default/v1/userinfo",
      "ClientId": "<client-id>",
      "ClientSecret": "<client-secret>",
      "OnUnauthenticatedRequest": "authenticate" } },
  { "Type": "forward", "Order": 2, "TargetGroupArn": "$TG_ARN" }
]
EOF
aws elbv2 create-rule --listener-arn <https-listener> --priority 10 \
  --conditions Field=path-pattern,Values='/*' --actions file://oidc-actions.json
rm oidc-actions.json
```

### B. Public sign-up / customer identity
Use a **Cognito user pool** (hosted UI, social + SAML/OIDC federation, MFA) as the
IdP for the ALB/CloudFront rule above, or integrate its JWTs in-app.

### C. APIs
Front with **API Gateway** and a **JWT authorizer** (Cognito or any OIDC) or a
**Lambda authorizer**. API Gateway also does throttling and can sit behind
CloudFront + WAF.

### D. Internal tools that must be reachable from anywhere
Prefer **AWS Verified Access** (identity- and device-aware, no VPN, per-app
policies) over exposing the app publicly at all — it's the Zero-Trust way to
publish employee apps.

> Whichever you choose, keep the WAF and CDN in front, and keep the app private
> with its SG accepting traffic only from the ALB.

---

## Enable edge logging

Keep the [baseline audit and flow logging](README.md#7a-enable-logging).
The baseline Terraform module creates those destinations; it does **not**
create the edge resources. Add an **ALL** flow log for the edge VPC using the
baseline delivery role/group, and configure request/inspection logs separately:

```bash
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
WAF_ARN=$(aws wafv2 list-web-acls --scope CLOUDFRONT --region us-east-1 \
  --query "WebACLs[?Name=='perimeter-waf'].ARN | [0]" --output text)
# CloudFront WAF logs stay in us-east-1 even when the app is elsewhere.
aws logs create-log-group --region us-east-1 --log-group-name aws-waf-logs-perimeter
aws logs put-retention-policy --region us-east-1 \
  --log-group-name aws-waf-logs-perimeter --retention-in-days 30
aws wafv2 put-logging-configuration --region us-east-1 \
  --logging-configuration "{\"ResourceArn\":\"$WAF_ARN\",\"LogDestinationConfigs\":[\"arn:aws:logs:us-east-1:$ACCOUNT_ID:log-group:aws-waf-logs-perimeter\"],\"RedactedFields\":[{\"SingleHeader\":{\"Name\":\"authorization\"}},{\"SingleHeader\":{\"Name\":\"cookie\"}},{\"QueryString\":{}}]}"

# Only if Network Firewall is deployed:
for GROUP in /perimeter/edge/network-flow /perimeter/edge/network-alert; do
  aws logs create-log-group --log-group-name "$GROUP"
  aws logs put-retention-policy --log-group-name "$GROUP" --retention-in-days 30
done
aws network-firewall update-logging-configuration --firewall-name <firewall-name> \
  --logging-configuration '{"LogDestinationConfigs":[{"LogType":"FLOW","LogDestinationType":"CloudWatchLogs","LogDestination":{"logGroup":"/perimeter/edge/network-flow"}},{"LogType":"ALERT","LogDestinationType":"CloudWatchLogs","LogDestination":{"logGroup":"/perimeter/edge/network-alert"}}]}'
```

For **ALB access logs**, create a separate private **SSE-S3** bucket in the ALB's
region with 30-day lifecycle retention and all public access blocked. Grant
`logdelivery.elasticloadbalancing.amazonaws.com` only `s3:PutObject` on
`<bucket-arn>/alb/AWSLogs/<account-id>/*`, using the
[ALB delivery policy](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/enable-access-logging.html).
Do not assume the CloudTrail-only bucket policy permits ALB delivery. Then:

```bash
aws elbv2 modify-load-balancer-attributes --load-balancer-arn "$ALB_ARN" \
  --attributes Key=access_logs.s3.enabled,Value=true \
    Key=access_logs.s3.bucket,Value=<edge-log-bucket> \
    Key=access_logs.s3.prefix,Value=alb
```

In the console, **ALB ▸ Attributes ▸ Monitoring ▸ Access logs** configures that
bucket; **CloudFront ▸ Distribution ▸ Logging** enables **standard logging v2**
to a separately authorized destination with retention. Prefer v2 over legacy
S3 logging, which has different ACL requirements. **WAF ▸ Web ACL ▸ Logging**
and **Network Firewall ▸ Firewall details ▸ Logging** configure the groups above.
Delivery needs the relevant log-delivery IAM/resource policies; keep grants
service-specific and do not overwrite existing destinations without review.

Generate one normal request and the WAF-blocked test below. Verify fresh
CloudFront/ALB request records, a WAF record with the expected terminating rule,
and firewall records after a test egress connection. Logs are asynchronous and
best-effort. Redact credentials/cookies and avoid sensitive query strings;
WAF log redaction does **not** redact sampled requests, so disable sampling or
configure WAF data protection separately if necessary. Give readers narrowly
scoped access, use private S3 access, and retain evidence before teardown.

---

## Guardrails

- **WAF logging** to CloudWatch Logs / S3 + **AWS WAF Bot Control** if you see
  automated abuse; alarm on the rate-rule and 5xx metrics.
- **Shield Advanced** if you need managed DDoS response and cost protection.
- **SCP/Config**: require WAF association on internet-facing ALBs/CloudFront
  (`CLOUDFRONT`/`REGIONAL` web ACL checks), forbid internet-facing ALBs without a
  WAF, and keep the baseline's "no public IP on workloads" rules — the app tier
  must stay private.
- **ACM + TLS 1.2+ only**; HSTS at CloudFront.

---

## Verify the edge

```bash
# 1. The app is reachable publicly through the CDN:
curl -sI https://app.example.com | head -1                 # HTTP/2 200 (or 302 to login if auth)

# 2. The ALB rejects anything that didn't come via CloudFront:
curl -sI https://<alb-dns-name>/ | head -1                 # 403 / connection refused

# 3. WAF blocks an obvious attack:
curl -s "https://app.example.com/?q=<script>alert(1)</script>" -o /dev/null -w '%{http_code}\n'  # 403

# 4. The app has no public IP and only the ALB SG can reach it (check in §3).
# 5. Rate limit trips after the threshold (loop the endpoint) -> 403.
```

---

## Teardown

Remove the edge in reverse dependency order. This takes the public entry point
away and leaves the private baseline untouched. The ALB, Network Firewall and
NAT gateway bill by the hour, so delete those first if you are only pausing.

Disable edge log delivery/delete its logging configuration and edge VPC flow
log before removing the corresponding resources. Preserve the CloudWatch
groups and S3 logs until the retention decision is approved; do not delete the
baseline trail or shared baseline logging role/group.

```bash
# 1. Remove the app.example.com alias record in Route 53, then disable and delete
#    CloudFront. A distribution must be Disabled and fully Deployed before it can
#    be deleted (allow several minutes).
DIST_ID=<distribution-id>
ETAG=$(aws cloudfront get-distribution-config --id "$DIST_ID" --query ETag --output text)
aws cloudfront get-distribution-config --id "$DIST_ID" --query DistributionConfig > cf-off.json
#    Edit cf-off.json: set the top-level "Enabled" to false. Then:
aws cloudfront update-distribution --id "$DIST_ID" --if-match "$ETAG" \
  --distribution-config file://cf-off.json
aws cloudfront wait distribution-deployed --id "$DIST_ID"
aws cloudfront delete-distribution --id "$DIST_ID" \
  --if-match "$(aws cloudfront get-distribution --id "$DIST_ID" --query ETag --output text)"

# 2. The WAF web ACL (CLOUDFRONT scope lives in us-east-1). It can only be deleted
#    once no distribution uses it.
WAF_ID=$(aws wafv2 list-web-acls --scope CLOUDFRONT --region us-east-1 \
  --query "WebACLs[?Name=='perimeter-waf'].Id" --output text)
WAF_LOCK=$(aws wafv2 get-web-acl --scope CLOUDFRONT --region us-east-1 \
  --name perimeter-waf --id "$WAF_ID" --query LockToken --output text)
aws wafv2 delete-web-acl --scope CLOUDFRONT --region us-east-1 \
  --name perimeter-waf --id "$WAF_ID" --lock-token "$WAF_LOCK"

# 3. The load balancer (its listeners and rules go with it), then the target group.
aws elbv2 delete-load-balancer --load-balancer-arn "$ALB_ARN"
aws elbv2 wait load-balancers-deleted --load-balancer-arns "$ALB_ARN"
aws elbv2 delete-target-group --target-group-arn "$TG_ARN"

# 4. Network Firewall, if you built §5. First point the edge route tables away
#    from the firewall endpoint, then delete firewall -> policy -> rule group.
aws network-firewall delete-firewall --firewall-name <firewall-name>
#    Wait until describe-firewall returns ResourceNotFoundException, then:
aws network-firewall delete-firewall-policy --firewall-policy-name <policy-name>
aws network-firewall delete-rule-group --rule-group-name egress-allow --type STATEFUL
#    NAT gateway and its Elastic IP, if you created them:
aws ec2 delete-nat-gateway --nat-gateway-id <nat-gateway-id>
aws ec2 wait nat-gateway-deleted --nat-gateway-ids <nat-gateway-id>
aws ec2 release-address --allocation-id <eip-allocation-id>

# 5. Unhook the app VPC: drop the rule that trusts the ALB SG and the route to
#    the edge CIDR, then delete the peering connection.
aws ec2 revoke-security-group-ingress --group-id <app-workload-sg> \
  --protocol tcp --port 443 --source-group "$ALB_SG"
aws ec2 delete-route --route-table-id <app-private-rt> --destination-cidr-block 10.1.0.0/16
aws ec2 delete-vpc-peering-connection --vpc-peering-connection-id "$PCX"

# 6. The edge VPC itself: security group, subnets, internet gateway, VPC.
#    (Delete any custom route tables you created in it first.)
aws ec2 delete-security-group --group-id "$ALB_SG"
for S in "$PUB_A" "$PUB_B" "$FW_A"; do aws ec2 delete-subnet --subnet-id "$S"; done
aws ec2 detach-internet-gateway --internet-gateway-id "$IGW" --vpc-id "$EDGE_VPC"
aws ec2 delete-internet-gateway --internet-gateway-id "$IGW"
aws ec2 delete-vpc --vpc-id "$EDGE_VPC"
```

> If `delete-security-group` or `delete-subnet` reports a `DependencyViolation`,
> the load balancer's network interfaces are still being released. Wait a minute
> and run it again.

A Cognito user pool or ACM certificate created for the app is separate from the
network and stays until you delete it.

---

## Doing it by hand (web console)

All of the above can be built in the console. Set your **Region** first.

### A. Edge VPC
1. **VPC ▸ Create VPC** → *VPC only*, name `perimeter-edge`, CIDR `10.1.0.0/16`;
   enable **DNS hostnames**. Create two **public subnets** (`10.1.0.0/24` AZ *a*,
   `10.1.1.0/24` AZ *b*) and one **firewall subnet** (`10.1.2.0/24`).
2. **Internet gateways ▸ Create** → attach to `perimeter-edge`.

### B. Peering
3. **VPC ▸ Peering connections ▸ Create** → Requester `perimeter-edge`, Accepter
   the baseline VPC → **Create**, then **Actions ▸ Accept**. In both VPCs' route
   tables add a route to the other's CIDR with target **Peering connection**.

### C. Web gateway (ALB)
4. **EC2 ▸ Security Groups ▸ Create** → `edge-alb-sg`, inbound HTTPS 443 from
   *Anywhere* (tightened in step 10).
5. **EC2 ▸ Load Balancers ▸ Create ▸ Application Load Balancer** →
   internet-facing, the two public subnets, SG `edge-alb-sg`. **Listeners**: HTTPS
   443, ACM certificate `app.example.com`. **Target group**: type **IP
   addresses**, protocol HTTPS, health check `/healthz`; register the app's
   private IP with Network **Other private IP address** and Availability Zone
   **All**, since it sits in the peered VPC. Create.
6. In the **baseline** VPC, edit the app workload SG → add inbound HTTPS 443 with
   **Source = edge-alb-sg**.

### D. WAF
7. **WAF & Shield ▸ Web ACLs ▸ Create web ACL** → Region **Global (CloudFront)**.
   Add managed rule groups: *Core rule set*, *Known bad inputs*, *Amazon IP
   reputation*; add a **Rate-based rule** (e.g. 2000 / 5 min / IP). Set rules to
   **Count** first, then Block. (You'll associate it to CloudFront in step 9.)

### E. Network firewall (optional)
8. **VPC ▸ Network Firewall ▸ Firewall policies ▸ Create** with a stateful
   domain **allowlist** rule group; **Create firewall** in the firewall subnet;
   then edit the edge route tables for distributed inspection (IGW→firewall,
   public→firewall, firewall→IGW). It is optional: without it, the public
   subnets route straight to the internet gateway.

### F. CDN + lock origin
9. **CloudFront ▸ Create distribution** → Origin = the ALB domain; add a custom
   origin header `X-Edge-Secret: <random>`; **Web ACL** = the one from step D;
   Viewer certificate = ACM cert for `app.example.com`.
10. On the ALB HTTPS listener add a rule: if header `X-Edge-Secret` ≠ the secret →
    **return 403**. Then edit `edge-alb-sg`: remove the `0.0.0.0/0` rule and add
    443 from the **managed prefix list**
    `com.amazonaws.global.cloudfront.origin-facing`.
11. **Route 53 ▸** create an **A/ALIAS** record `app.example.com` → the CloudFront
    distribution.

### G. Authentication (optional)
12. Create a **Cognito user pool** (hosted UI + domain + app client). On the ALB
    HTTPS listener, add a rule **Authenticate (Cognito)** → then **Forward** to
    the target group. (Or **Authenticate (OIDC)** for an external IdP.)

### H. Verify
13. Browse `https://app.example.com` (expect the app, or a login redirect); hit
    the raw ALB DNS (expect **403**); send an XSS-looking query string (expect
    **403** from WAF); confirm the app instance shows **no public IP**.

### I. Teardown
14. **Route 53** → delete the `app.example.com` alias record. **CloudFront ▸
    Distributions** → select the distribution → **Disable**; when its status
    returns to *Deployed*, select it again → **Delete**.
15. **WAF & Shield ▸ Web ACLs** (Region **Global (CloudFront)**) → delete
    `perimeter-waf`.
16. **EC2 ▸ Load Balancers** → delete `perimeter-alb`. **Target Groups** → delete
    `perimeter-tg`.
17. If you built step 8: put the edge route tables back to the internet gateway,
    then **VPC ▸ Network Firewall** → delete the **firewall**, then its
    **policy**, then the **rule group**. **NAT gateways** → delete; **Elastic
    IPs** → release the address.
18. In the **baseline** VPC: on the app workload SG remove the inbound rule whose
    source is `edge-alb-sg`, and in its route table remove the `10.1.0.0/16`
    route. **VPC ▸ Peering connections** → delete the connection.
19. **VPC ▸ Your VPCs** → select `perimeter-edge` → **Actions ▸ Delete VPC**. The
    console removes its subnets, route tables, security groups and internet
    gateway with it.

---

## Build it with Terraform

The same edge as a Terraform module, in [`terraform-edge/`](terraform-edge/).
It builds on the [baseline module](README.md#build-it-with-terraform): apply
that first, then hand four of its outputs to this one.

```bash
cd aws/terraform
terraform output vpc_id vpc_cidr private_route_table_id workload_security_group_id

cd ../terraform-edge
cp terraform.tfvars.example terraform.tfvars     # then put your real values in it
terraform init
terraform plan                                    # read it before you apply
terraform apply
terraform output cloudfront_domain_name           # point the hostname here
```

```hcl
# terraform.tfvars
region   = "us-east-1"
hostname = "app.example.com"

app_vpc_id            = "<vpc_id from the baseline>"
app_vpc_cidr          = "10.0.0.0/16"
app_route_table_ids   = ["<private_route_table_id from the baseline>"]
app_security_group_id = "<workload_security_group_id from the baseline>"
app_private_ips       = ["10.0.1.10"]

alb_certificate_arn        = "<ACM certificate in your region>"
cloudfront_certificate_arn = "<ACM certificate in us-east-1>"

waf_mode = "count"                 # read the logs, then switch to "block"
# create_network_firewall = true   # about $288 a month
```

`app_private_ips` must be something that answers HTTPS on `app_port` and
`health_check_path`. The baseline's Ubuntu host does not: it serves nothing on
443, so pointed at it the site returns `503`.

The module builds the finished state directly. The load balancer's security
group never opens to the world, the listener answers `403` unless the request
carries the secret header CloudFront adds, and that secret is generated for
you (`terraform output -raw origin_secret`).

| Part of this guide                         | In the module                                                         |
| ------------------------------------------ | --------------------------------------------------------------------- |
| §1 Edge VPC                                | Yes. Overlapping ranges are refused at plan time                       |
| §2 Peering                                 | Yes, with routes both ways                                             |
| §3 Load balancer and the app's rule        | Yes                                                                   |
| §3 ACM certificates                        | No. Pass their ARNs; CloudFront's must be in us-east-1                 |
| §4 WAF web ACL                             | Yes. `waf_mode` starts every rule in count mode                        |
| §5 Network Firewall                        | Opt-in (`create_network_firewall`, `egress_allowed_domains`)           |
| §6 CloudFront and the origin lock          | Yes, both locks. Caching is off until you choose a cache policy        |
| §6 DNS record                              | Opt-in (`route53_zone_id`)                                             |
| Authentication at the listener             | No. A comment on the listener rule shows where it goes                 |
| Edge logging                               | On by default (`enable_logging`): WAF, edge flow log, ALB access logs, firewall logs. CloudFront standard logging is not included |

**Files**

- [`versions.tf`](terraform-edge/versions.tf): Terraform and provider versions, and the us-east-1 provider CloudFront needs
- [`variables.tf`](terraform-edge/variables.tf): every input
- [`main.tf`](terraform-edge/main.tf): the edge VPC, peering, load balancer and the app's rule
- [`waf.tf`](terraform-edge/waf.tf): the web ACL and its rules
- [`firewall.tf`](terraform-edge/firewall.tf): Network Firewall and the inspection routing
- [`cloudfront.tf`](terraform-edge/cloudfront.tf): the distribution, the origin secret and the DNS record
- [`logging.tf`](terraform-edge/logging.tf): log groups, the access-log bucket and their delivery policies
- [`outputs.tf`](terraform-edge/outputs.tf): addresses, IDs and the origin secret
- [`terraform.tfvars.example`](terraform-edge/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5,
> `hashicorp/aws` 6.75.0 and `hashicorp/random` 3.9.1, and its mocked plan
> tests pass. It has **not** been applied to a live account. Run
> `terraform validate`, read the plan and try it in a sandbox first. The
> origin secret is stored in the Terraform state, so protect the state. State
> is local unless you add a backend.

Run `terraform test` with Terraform **1.11+** for
[`tests/edge.tftest.hcl`](terraform-edge/tests/edge.tftest.hcl). Mocked plans
check that the load balancer admits only CloudFront, that forwarding requires
the secret header, that the app trusts only the load balancer, the WAF modes,
that the firewall is absent unless asked for, and log retention. They create
nothing and do not prove live behaviour.

---

## What it costs

| Component                           | List price                                                                 | About per month |
| ----------------------------------- | -------------------------------------------------------------------------- | --------------- |
| CloudFront, pay as you go           | First 1 TB and 10 million requests free, then $0.085/GB and $0.01 per 10,000 HTTPS requests | From $0 |
| CloudFront, flat-rate plan          | Free $0, Pro $15, Business $200, Premium $1,000 per distribution. WAF and DDoS protection included, no overage | $0 to $1,000 |
| AWS WAF web ACL, pay as you go      | $5 + $1 per rule + $0.60 per million requests                               | $9 with the four rules in §4 |
| Application Load Balancer           | $0.0225/hour + $0.008 per LCU-hour                                          | $16.43          |
| NAT gateway, only if the edge VPC needs one | $0.045/hour + $0.045/GB                                              | $32.85          |
| Network Firewall endpoint, per AZ   | $0.395/hour + $0.065/GB                                                     | $288.35         |
| Fargate task, 0.5 vCPU and 1 GB     | $0.04048 per vCPU-hour + $0.004445 per GB-hour                              | $18.02          |
| VPC peering                         | No hourly charge                                                            | $0              |
| Request, WAF, firewall and edge flow logs | CloudWatch/S3 ingestion, storage, requests and queries                      | By usage        |

Network Firewall is the expensive piece. With it, the edge is about $314 a
month before traffic, compute and logging; a NAT gateway associated with the firewall
has its own hourly and processing charges waived. Without it (the simpler
alternative in §5), the load balancer and WAF come to about $25.

> List prices in US dollars for US East (N. Virginia), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [AWS Pricing Calculator](https://calculator.aws/) before you budget.

---

## Checklist

- [ ] Edge VPC CIDR does **not** overlap the app VPC; peering routes exist both ways.
- [ ] Public ALB is the only internet-facing listener; app SG accepts 443 from the ALB SG only.
- [ ] WAF web ACL (managed rules + rate limit) is associated with CloudFront (and/or the ALB).
- [ ] CloudFront fronts the ALB; origin locked by secret header **and** the CloudFront prefix list.
- [ ] If you built §5, Network Firewall inspects everything entering and leaving the edge VPC. The app's own egress stays closed, or goes through a Transit Gateway to an inspection VPC.
- [ ] App stays private with no public IP; all state/secrets reached over the baseline's private endpoints.
- [ ] Public-but-authenticated apps offload login at the ALB/CloudFront (Cognito/OIDC) or use Verified Access.
- [ ] TLS 1.2+ only, ACM certs, WAF + ALB logging on.
- [ ] CloudFront, ALB, WAF, edge flow and deployed firewall logs deliver fresh records; retention, redaction and reader access are reviewed.
- [ ] Verification above passes.

---

## Trademarks

"AWS" and the AWS "smile" logo are trademarks of Amazon.com, Inc. or its
affiliates. The badge in this document is a simplified, stylized representation
used only to identify the platform this guide targets — it is **not** an official
Amazon asset.
