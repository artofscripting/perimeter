<img src="logo.svg" alt="Amazon Web Services" height="52">

# AWS — Locked-Down VPC, Access Restricted to a Known IP Allowlist

This guide builds an AWS environment where:

1. **Every asset lives inside one VPC** — no workload has a public IP by default.
2. **There is no bastion/jump host.** Instead, *all* ingress is restricted to a
   single, centrally-managed **allowlist of known IP/CIDR ranges** (your offices,
   VPNs, admin workstations). The allowlist lives in one place — a **managed
   prefix list** — and every security-group rule references it, so the perimeter
   is defined and updated in exactly one object.
3. **All AWS services are reached privately from inside the VPC** — managed
   services (S3, Secrets Manager, SSM, RDS, ECR, …) are consumed over VPC
   endpoints / PrivateLink and resolve to private IPs. Nothing egresses to a
   public service endpoint over the internet.

The same known set also gates the AWS console and API, which no network rule
covers: see [Lock the console and API to the allowlist](#lock-the-console-and-api-to-the-allowlist).

> **No CLI access?** Every step below has a click-by-click equivalent in
> [Doing it by hand (web console)](#doing-it-by-hand-web-console).
>
> **Prefer infrastructure as code?** The same build is a Terraform module: see
> [Build it with Terraform](#build-it-with-terraform).

---

## Reference architecture

```mermaid
flowchart TB
  known["Known networks: HQ, VPN, admins"] --> allow["Managed prefix list<br/>Single IP allowlist"]
  subgraph vpc["VPC: 10.0.0.0/16"]
    subgraph appnet["App subnet: 10.0.1.0/24"]
      app["EC2 workloads<br/>No public IP"]
      lb["Optional internal load balancer"]
      ubuntu["Secure Ubuntu 24.04<br/>No public IP; Session Manager; CloudWatch agent"]
    end
    subgraph datanet["Endpoint / data subnet: 10.0.2.0/24"]
      endpoints["Interface endpoints: SSM, Secrets Manager, ECR, Logs, STS, KMS<br/>PrivateLink and private DNS"]
      rds["RDS<br/>No public access"]
    end
    gateway["Gateway endpoints: S3 and DynamoDB"]
    dns["Route 53 private DNS and Resolver"]
    app --> endpoints
    app --> gateway
    app --> rds
    ubuntu --> endpoints
  end
  allow -->|Security group ingress| app
  allow -->|Security group ingress| ubuntu
  endpoints -->|Logs| logs["CloudWatch Logs<br/>Ubuntu syslog, VPC flow logs, CloudTrail"]
  allow -.->|Optional| lb
  lb --> app
  endpoints --> services["AWS managed services"]
  gateway --> services
```

<details>
<summary>Text version of the diagram</summary>

```
   Known networks only                 ┌──────────────────────────────────────────┐
   ┌─────────────────────┐             │              VPC  10.0.0.0/16              │
   │ HQ    203.0.113.0/24 │            │                                            │
   │ VPN   198.51.100.7/32│──┐         │  ┌──────────────────────────────────────┐ │
   │ Admin 192.0.2.10/32  │  │ allow   │  │ Ingress subnet 10.0.0.0/24 (optional) │ │
   └─────────────────────┘  │ only    │  │  [ALB / public svc]  SG=allowlist only │ │
            │                └────────▶│  └───────────────────┬──────────────────┘ │
            │  (or Site-to-Site VPN)   │                      │                     │
            └─────────────────────────▶│  ┌───────────────────▼──────────────────┐ │
       Managed prefix list             │  │ App subnet 10.0.1.0/24                 │ │
       "perimeter-allowlist"           │  │  [Workloads]  (no public IP)           │ │
       = the single known set          │  └───────────────────┬──────────────────┘ │
       referenced by every SG rule     │                      │                     │
                                        │  ┌───────────────────▼──────────────────┐ │
                                        │  │ Endpoint/Data subnet 10.0.2.0/24       │ │
                                        │  │  Interface endpoints (PrivateLink):    │ │
                                        │  │   ssm, secretsmanager, ecr.*, logs,    │ │
                                        │  │   sts, kms …   Gateway: s3, dynamodb    │ │
                                        │  │  [RDS] (no public access)              │ │
                                        │  └───────────────────────────────────────┘ │
                                        │  Route 53 private hosted zones + Resolver  │
                                        └──────────────────────────────────────────┘
```

</details>

**Placeholders to replace**

| Placeholder   | Example                              | Meaning                               |
| ------------- | ------------------------------------ | ------------------------------------- |
| `REGION`      | `us-east-1`                          | Target region                         |
| The allowlist | `203.0.113.0/24`, `198.51.100.7/32`  | Your known-good source ranges         |
| `10.0.0.0/16` | —                                    | VPC CIDR                              |

```bash
export AWS_DEFAULT_REGION=us-east-1
```

---

## 1. Create the VPC and subnets

> **Will this network ever connect to another cloud?** Two networks with the
> same range cannot be connected, and every baseline in this repository is
> written with the same one. Decide before you build, because a deployed
> network cannot simply be renumbered: on the site, enter a different
> **Network range** under **Your values** and every command, Terraform example
> and diagram in this guide moves to it. With Terraform, set `vpc_cidr`, `app_subnet_cidr` and
> `endpoint_subnet_cidr`. The
> [peering guides](../peering/aws-azure.md) are written for AWS at 10.0.0.0/16,
> Azure at 10.20.0.0/16 and Google Cloud at 10.40.0.0/16; avoid
> `10.1.0.0/16`, which the public-edge guides use.

```bash
VPC_ID=$(aws ec2 create-vpc \
  --cidr-block 10.0.0.0/16 \
  --tag-specifications 'ResourceType=vpc,Tags=[{Key=Name,Value=perimeter-vpc}]' \
  --query 'Vpc.VpcId' --output text)

# DNS support + hostnames are REQUIRED for interface endpoints and private DNS
aws ec2 modify-vpc-attribute --vpc-id "$VPC_ID" --enable-dns-support '{"Value":true}'
aws ec2 modify-vpc-attribute --vpc-id "$VPC_ID" --enable-dns-hostnames '{"Value":true}'

APP_SUBNET=$(aws ec2 create-subnet --vpc-id "$VPC_ID" \
  --cidr-block 10.0.1.0/24 --availability-zone ${AWS_DEFAULT_REGION}a \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=perimeter-app}]' \
  --query 'Subnet.SubnetId' --output text)

# A different AZ from the app subnet: the RDS subnet group in §5 must span two.
ENDPOINT_SUBNET=$(aws ec2 create-subnet --vpc-id "$VPC_ID" \
  --cidr-block 10.0.2.0/24 --availability-zone ${AWS_DEFAULT_REGION}b \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=perimeter-endpoints}]' \
  --query 'Subnet.SubnetId' --output text)

# Create the ingress subnet ONLY if you must expose a public-facing service (ALB).
# For a VPN-only design you can skip it — nothing is internet-facing at all.
INGRESS_SUBNET=$(aws ec2 create-subnet --vpc-id "$VPC_ID" \
  --cidr-block 10.0.0.0/24 --availability-zone ${AWS_DEFAULT_REGION}a \
  --tag-specifications 'ResourceType=subnet,Tags=[{Key=Name,Value=perimeter-ingress}]' \
  --query 'Subnet.SubnetId' --output text)

echo "VPC=$VPC_ID APP=$APP_SUBNET ENDPOINT=$ENDPOINT_SUBNET INGRESS=$INGRESS_SUBNET"
```

Do **not** set `--map-public-ip-on-launch` on the app or endpoint subnets. Those
hold private assets with no public IPs.

---

## 2. Routing

Private route table (no `0.0.0.0/0`) for the app and endpoint subnets:

```bash
PRIVATE_RT=$(aws ec2 create-route-table --vpc-id "$VPC_ID" \
  --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=perimeter-private-rt}]' \
  --query 'RouteTable.RouteTableId' --output text)
aws ec2 associate-route-table --route-table-id "$PRIVATE_RT" --subnet-id "$APP_SUBNET"
aws ec2 associate-route-table --route-table-id "$PRIVATE_RT" --subnet-id "$ENDPOINT_SUBNET"
```

If you created an ingress subnet, give **only that subnet** an internet-gateway
route:

```bash
IGW=$(aws ec2 create-internet-gateway --query 'InternetGateway.InternetGatewayId' --output text)
aws ec2 attach-internet-gateway --vpc-id "$VPC_ID" --internet-gateway-id "$IGW"
INGRESS_RT=$(aws ec2 create-route-table --vpc-id "$VPC_ID" --query 'RouteTable.RouteTableId' --output text)
aws ec2 create-route --route-table-id "$INGRESS_RT" --destination-cidr-block 0.0.0.0/0 --gateway-id "$IGW"
aws ec2 associate-route-table --route-table-id "$INGRESS_RT" --subnet-id "$INGRESS_SUBNET"
```

> **VPN-only variant (most locked-down):** skip the IGW and ingress subnet
> entirely, attach an AWS **Site-to-Site VPN** or **Client VPN**, and let the
> allowlist below be your on-prem / VPN client CIDRs. Then no asset is ever
> internet-reachable and all access arrives over the tunnel.

---

## 3. The allowlist — the single "known set of IP/CIDRs"

Put every trusted source range into one **managed prefix list**. This is the
heart of the design: the perimeter is this one object, and you change access for
the whole environment by editing it — never by touching individual rules.

```bash
ALLOWLIST_ID=$(aws ec2 create-managed-prefix-list \
  --prefix-list-name perimeter-allowlist \
  --max-entries 10 --address-family IPv4 \
  --entries \
     Cidr=203.0.113.0/24,Description="HQ office" \
     Cidr=198.51.100.7/32,Description="Corp VPN egress" \
     Cidr=192.0.2.10/32,Description="On-call admin" \
  --query 'PrefixList.PrefixListId' --output text)
echo "ALLOWLIST=$ALLOWLIST_ID"
```

Keep `--max-entries` small. Each security-group rule that references the list
counts as that many rules toward the group's quota (60 by default), so three
rules against a 50-entry list would not fit. Raise it later with
`aws ec2 modify-managed-prefix-list --max-entries` when you need more room.

**To change who can reach the environment later**, edit the list once:

```bash
# Add a range
aws ec2 modify-managed-prefix-list --prefix-list-id "$ALLOWLIST_ID" \
  --current-version $(aws ec2 describe-managed-prefix-lists --prefix-list-ids "$ALLOWLIST_ID" \
      --query 'PrefixLists[0].Version' --output text) \
  --add-entries Cidr=203.0.113.64/26,Description="New branch office"

# Remove a range
aws ec2 modify-managed-prefix-list --prefix-list-id "$ALLOWLIST_ID" \
  --current-version $(aws ec2 describe-managed-prefix-lists --prefix-list-ids "$ALLOWLIST_ID" \
      --query 'PrefixLists[0].Version' --output text) \
  --remove-entries Cidr=192.0.2.10/32
```

Every security group that references `$ALLOWLIST_ID` picks up the change
automatically — one edit, whole-fleet effect.

The list needs **at least one** entry and holds as many as `--max-entries`
allows: one office, or an office plus a VPN plus a few admins. When you add or
remove a network, also update anything that copied the ranges by value: the
console/API policy in §7 and the Ubuntu host firewall in §7b (`ufw allow` /
`ufw delete allow`, or re-apply Terraform, which renders both from the same
variable).

---

## 4. Security groups that reference the allowlist (never raw CIDRs)

The rule that enforces the perimeter uses `--source-prefix-list-ids`, **not**
`--cidr`. That is what keeps the known set in one place.

**Workload SG** — admin SSH/RDP and app ports, all from the allowlist only:

```bash
WORKLOAD_SG=$(aws ec2 create-security-group --group-name perimeter-workload-sg \
  --description "Private workloads" --vpc-id "$VPC_ID" --query 'GroupId' --output text)

# SSH only from known networks
aws ec2 authorize-security-group-ingress --group-id "$WORKLOAD_SG" \
  --ip-permissions IpProtocol=tcp,FromPort=22,ToPort=22,PrefixListIds="[{PrefixListId=$ALLOWLIST_ID,Description=allowlist}]"
# RDP only from known networks (Windows)
aws ec2 authorize-security-group-ingress --group-id "$WORKLOAD_SG" \
  --ip-permissions IpProtocol=tcp,FromPort=3389,ToPort=3389,PrefixListIds="[{PrefixListId=$ALLOWLIST_ID,Description=allowlist}]"
# App HTTPS only from known networks
aws ec2 authorize-security-group-ingress --group-id "$WORKLOAD_SG" \
  --ip-permissions IpProtocol=tcp,FromPort=443,ToPort=443,PrefixListIds="[{PrefixListId=$ALLOWLIST_ID,Description=allowlist}]"
```

**Public ALB SG** (only if you built the ingress subnet) — 443 from the
allowlist, then the ALB forwards to the workload SG internally:

```bash
ALB_SG=$(aws ec2 create-security-group --group-name perimeter-alb-sg \
  --description "Public ALB, allowlist only" --vpc-id "$VPC_ID" --query 'GroupId' --output text)
aws ec2 authorize-security-group-ingress --group-id "$ALB_SG" \
  --ip-permissions IpProtocol=tcp,FromPort=443,ToPort=443,PrefixListIds="[{PrefixListId=$ALLOWLIST_ID,Description=allowlist}]"
# Workloads accept traffic from the ALB SG only
aws ec2 authorize-security-group-ingress --group-id "$WORKLOAD_SG" \
  --protocol tcp --port 443 --source-group "$ALB_SG"
```

> **Rule of thumb:** no ingress rule anywhere should contain `0.0.0.0/0`. If a
> rule needs a public source, it references the prefix list instead.

Optionally add a **network ACL** on the subnets that denies everything except the
allowlist at the subnet boundary too — a second, stateless layer under the SGs.

---

## 5. Private access to AWS services ("accessed locally to the VPC")

Workloads reach AWS APIs **without leaving the VPC**.

- **Gateway endpoints** (free): S3 and DynamoDB — added as routes.
- **Interface endpoints** (PrivateLink): everything else — an ENI with a private
  IP in the endpoint subnet, with private DNS so the normal service hostname
  resolves privately.

```bash
ENDPOINT_SG=$(aws ec2 create-security-group --group-name perimeter-endpoint-sg \
  --description "VPC interface endpoints" --vpc-id "$VPC_ID" --query 'GroupId' --output text)
# Endpoints answer 443 from inside the VPC only
aws ec2 authorize-security-group-ingress --group-id "$ENDPOINT_SG" \
  --protocol tcp --port 443 --cidr 10.0.0.0/16

for SVC in ssm ssmmessages ec2messages secretsmanager ecr.api ecr.dkr logs sts kms monitoring; do
  aws ec2 create-vpc-endpoint \
    --vpc-id "$VPC_ID" --vpc-endpoint-type Interface \
    --service-name com.amazonaws.${AWS_DEFAULT_REGION}.${SVC} \
    --subnet-ids "$ENDPOINT_SUBNET" --security-group-ids "$ENDPOINT_SG" \
    --private-dns-enabled \
    --tag-specifications "ResourceType=vpc-endpoint,Tags=[{Key=Name,Value=endpoint-${SVC}}]"
done

aws ec2 create-vpc-endpoint --vpc-id "$VPC_ID" --vpc-endpoint-type Gateway \
  --service-name com.amazonaws.${AWS_DEFAULT_REGION}.s3 --route-table-ids "$PRIVATE_RT"
aws ec2 create-vpc-endpoint --vpc-id "$VPC_ID" --vpc-endpoint-type Gateway \
  --service-name com.amazonaws.${AWS_DEFAULT_REGION}.dynamodb --route-table-ids "$PRIVATE_RT"
```

**Endpoint policies (recommended):** attach a policy to each endpoint allowing
only your account's resources, so even a leaked credential can't reach another
account through your endpoint.

### Private databases (RDS)

```bash
# The database gets its own SG: PostgreSQL from the workloads and nothing else
DB_SG=$(aws ec2 create-security-group --group-name perimeter-db-sg \
  --description "Private database" --vpc-id "$VPC_ID" --query 'GroupId' --output text)
aws ec2 authorize-security-group-ingress --group-id "$DB_SG" \
  --protocol tcp --port 5432 --source-group "$WORKLOAD_SG"

# The two subnets sit in different AZs, which a DB subnet group requires
aws rds create-db-subnet-group --db-subnet-group-name perimeter-db \
  --db-subnet-group-description "private db" --subnet-ids "$APP_SUBNET" "$ENDPOINT_SUBNET"

aws rds create-db-instance \
  --db-instance-identifier perimeter-db \
  --engine postgres --db-instance-class db.t3.micro --allocated-storage 20 \
  --master-username dbadmin --manage-master-user-password \
  --db-subnet-group-name perimeter-db \
  --vpc-security-group-ids "$DB_SG" \
  --no-publicly-accessible
```

The DB endpoint resolves to a private IP, accepts connections only from the
workload SG, and its password is read from Secrets Manager over PrivateLink.

---

## 6. Private DNS

Interface endpoints with `--private-dns-enabled` already override the public
service hostnames inside the VPC. For your own internal names, use a Route 53
**private hosted zone** bound to the VPC:

```bash
aws route53 create-hosted-zone --name internal.perimeter. \
  --vpc VPCRegion=${AWS_DEFAULT_REGION},VPCId=$VPC_ID \
  --hosted-zone-config PrivateZone=true \
  --caller-reference "$(date +%s)"
```

Keep the VPC DHCP option set on `AmazonProvidedDNS` so the `.2` resolver answers
the private zone and the endpoint hostnames.

---

## 7. Deny public exposure by policy (defense in depth)

So a future change can't quietly bypass the allowlist:

- **SCP / IAM guardrails:** deny `ec2:AuthorizeSecurityGroupIngress` when the
  source is `0.0.0.0/0` on ports 22/3389 (force prefix-list sources); deny
  `ec2:RunInstances` with a public IP; deny `rds:CreateDBInstance` with
  `PubliclyAccessible=true`; deny creating internet gateways outside the ingress
  account/VPC.
- **AWS Config rules:** `vpc-sg-open-only-to-authorized-ports`, `restricted-ssh`,
  `restricted-common-ports`, `rds-instance-public-access-check`,
  `ec2-instance-no-public-ip`, `s3-bucket-public-read-prohibited`.
- **Empty the default SG** so nothing lands on an open group:

```bash
DEFAULT_SG=$(aws ec2 describe-security-groups --filters Name=vpc-id,Values=$VPC_ID \
  Name=group-name,Values=default --query 'SecurityGroups[0].GroupId' --output text)
aws ec2 revoke-security-group-ingress --group-id "$DEFAULT_SG" \
  --protocol -1 --source-group "$DEFAULT_SG" 2>/dev/null || true
```

### Lock the console and API to the allowlist

Security groups decide which packets reach your workloads. The AWS console and
API are a separate door: with valid credentials they work from anywhere unless
IAM says otherwise. Close it with a deny policy that admits a request only when
it comes from the known ranges, from inside the VPC, or from an AWS service
acting for you.

IAM cannot reference a prefix list, so the policy carries the ranges itself.
Generate it from the prefix list, so the list stays the one place you edit:

```bash
CIDRS=$(aws ec2 get-managed-prefix-list-entries --prefix-list-id "$ALLOWLIST_ID" \
  --query 'Entries[].Cidr' --output json)

cat > known-networks-only.json <<JSON
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyOutsideKnownNetworks",
    "Effect": "Deny",
    "Action": "*",
    "Resource": "*",
    "Condition": {
      "NotIpAddressIfExists":    { "aws:SourceIp": $CIDRS },
      "StringNotEqualsIfExists": { "aws:SourceVpc": "$VPC_ID" },
      "BoolIfExists":            { "aws:ViaAWSService": "false" },
      "ArnNotLikeIfExists":      { "aws:PrincipalArn": [
        "arn:aws:iam::*:role/aws-service-role/*",
        "arn:aws:iam::*:role/perimeter-break-glass"
      ] }
    }
  }]
}
JSON
```

The deny applies only when every condition holds, so a request escapes it by
meeting any one of them:

| Condition           | What it lets through                                                              |
| ------------------- | --------------------------------------------------------------------------------- |
| `aws:SourceIp`      | Calls from a public address in the allowlist                                      |
| `aws:SourceVpc`     | Calls made inside the VPC through its endpoints, which carry no public address    |
| `aws:ViaAWSService` | Calls an AWS service makes on your behalf, such as CloudFormation building a stack |
| `aws:PrincipalArn`  | Service-linked roles, and one named break-glass role                              |

```bash
# With AWS Organizations: a service control policy binds every principal in the
# member accounts under the target, including their root users.
SCP_ID=$(aws organizations create-policy --name known-networks-only \
  --type SERVICE_CONTROL_POLICY \
  --description "API calls only from the allowlist or the VPC" \
  --content file://known-networks-only.json \
  --query 'Policy.PolicySummary.Id' --output text)
aws organizations attach-policy --policy-id "$SCP_ID" --target-id <ou-or-account-id>

# Without Organizations: attach it as an IAM policy to every group and role
# people use. An identity policy only binds what it is attached to.
aws iam create-policy --policy-name known-networks-only \
  --policy-document file://known-networks-only.json
aws iam attach-group-policy --group-name <admins-group> \
  --policy-arn arn:aws:iam::<account-id>:policy/known-networks-only
```

After you edit the prefix list, rebuild the file and push it again with
`aws organizations update-policy --policy-id "$SCP_ID" --content file://known-networks-only.json`.

> **This policy can lock you out.** Create the `perimeter-break-glass` role
> first, with strong MFA and an alert on its use. Attach the policy to one test
> user or OU, confirm it behaves, then widen it. Service control policies never
> apply to the organization's management account, which remains the way back in.
> [If you get locked out](#if-you-get-locked-out) covers the recovery.
>
> Workloads that call AWS through a NAT gateway instead of a VPC endpoint arrive
> from the NAT's public address: add the endpoint, or add that address to the
> allowlist. The sign-in page still loads from anywhere; what the policy refuses
> is every action after it. A service control policy is limited to 5,120
> characters, so keep the allowlist aggregated.

---

## 7a. Enable logging

Enable **VPC Flow Logs** for accepted and rejected traffic, and a **multi-region
CloudTrail trail** for account-wide management events, including allowlist,
security-group and IAM changes. The Terraform module enables both by default.
Keep CloudWatch logs for **30 days**; the encrypted, versioned S3 audit archive
expires current objects after 30 days and noncurrent versions after another
30 days. This is operational retention, not an immutable compliance archive.

For a CLI build, create the destinations and delivery permissions first:

```bash
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
FLOW_GROUP=/perimeter/perimeter/vpc-flow
AUDIT_BUCKET="perimeter-audit-${ACCOUNT_ID}-${AWS_DEFAULT_REGION}"
TRAIL_ARN="arn:aws:cloudtrail:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:trail/perimeter-audit"
S3_VPCE=$(aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-id,Values="$VPC_ID" Name=service-name,Values="com.amazonaws.${AWS_DEFAULT_REGION}.s3" \
  --query 'VpcEndpoints[0].VpcEndpointId' --output text)

aws logs create-log-group --log-group-name "$FLOW_GROUP"
aws logs put-retention-policy --log-group-name "$FLOW_GROUP" --retention-in-days 30
cat > flow-trust.json <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Service":"vpc-flow-logs.amazonaws.com"},"Action":"sts:AssumeRole",
 "Condition":{"StringEquals":{"aws:SourceAccount":"$ACCOUNT_ID"},
 "ArnLike":{"aws:SourceArn":"arn:aws:ec2:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:vpc-flow-log/*"}}}]}
EOF
FLOW_ROLE=$(aws iam create-role --role-name perimeter-flow-logs \
  --assume-role-policy-document file://flow-trust.json --query Role.Arn --output text)
cat > flow-delivery.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:DescribeLogStreams","logs:PutLogEvents"],
  "Resource":["arn:aws:logs:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:log-group:${FLOW_GROUP}","arn:aws:logs:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:log-group:${FLOW_GROUP}:*"]},
 {"Effect":"Allow","Action":"logs:DescribeLogGroups","Resource":"*"}]}
EOF
aws iam put-role-policy --role-name perimeter-flow-logs --policy-name flow-delivery \
  --policy-document file://flow-delivery.json
aws ec2 create-flow-logs --resource-type VPC --resource-ids "$VPC_ID" \
  --traffic-type ALL --log-destination-type cloud-watch-logs \
  --log-group-name "$FLOW_GROUP" --deliver-logs-permission-arn "$FLOW_ROLE" \
  --max-aggregation-interval 60

if [ "$AWS_DEFAULT_REGION" = us-east-1 ]; then
  aws s3api create-bucket --bucket "$AUDIT_BUCKET"
else
  aws s3api create-bucket --bucket "$AUDIT_BUCKET" \
    --create-bucket-configuration "LocationConstraint=$AWS_DEFAULT_REGION"
fi
aws s3api put-public-access-block --bucket "$AUDIT_BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-ownership-controls --bucket "$AUDIT_BUCKET" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
aws s3api put-bucket-encryption --bucket "$AUDIT_BUCKET" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-bucket-versioning --bucket "$AUDIT_BUCKET" \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket "$AUDIT_BUCKET" \
  --lifecycle-configuration '{"Rules":[{"ID":"expire-audit-logs","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":30},"NoncurrentVersionExpiration":{"NoncurrentDays":30}}]}'
cat > audit-bucket-policy.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Sid":"CloudTrailAclCheck","Effect":"Allow","Principal":{"Service":"cloudtrail.amazonaws.com"},
  "Action":"s3:GetBucketAcl","Resource":"arn:aws:s3:::$AUDIT_BUCKET",
  "Condition":{"StringEquals":{"aws:SourceArn":"$TRAIL_ARN"}}},
 {"Sid":"CloudTrailWrite","Effect":"Allow","Principal":{"Service":"cloudtrail.amazonaws.com"},
  "Action":"s3:PutObject","Resource":"arn:aws:s3:::$AUDIT_BUCKET/AWSLogs/$ACCOUNT_ID/*",
  "Condition":{"StringEquals":{"aws:SourceArn":"$TRAIL_ARN","s3:x-amz-acl":"bucket-owner-full-control"}}},
 {"Sid":"DenyInsecureTransport","Effect":"Deny","Principal":"*","Action":"s3:*",
  "Resource":["arn:aws:s3:::$AUDIT_BUCKET","arn:aws:s3:::$AUDIT_BUCKET/*"],
  "Condition":{"Bool":{"aws:SecureTransport":"false","aws:PrincipalIsAWSService":"false"}}},
 {"Sid":"ReadThroughVpcEndpointOnly","Effect":"Deny","Principal":"*",
  "Action":["s3:GetObject","s3:GetObjectVersion","s3:ListBucket","s3:ListBucketVersions"],
  "Resource":["arn:aws:s3:::$AUDIT_BUCKET","arn:aws:s3:::$AUDIT_BUCKET/*"],
  "Condition":{"StringNotEquals":{"aws:SourceVpce":"$S3_VPCE"},"Bool":{"aws:PrincipalIsAWSService":"false"}}}]}
EOF
aws s3api put-bucket-policy --bucket "$AUDIT_BUCKET" --policy file://audit-bucket-policy.json
aws cloudtrail create-trail --name perimeter-audit --s3-bucket-name "$AUDIT_BUCKET" \
  --is-multi-region-trail --include-global-service-events --enable-log-file-validation
aws cloudtrail put-event-selectors --trail-name perimeter-audit \
  --event-selectors '[{"ReadWriteType":"All","IncludeManagementEvents":true}]'
aws cloudtrail start-logging --name perimeter-audit
```

Check `create-flow-logs`' **Unsuccessful** array as well as the command exit
status; IAM propagation can delay initial delivery. CloudTrail delivers through
its service principal, not your VPC endpoint. Readers need explicit IAM access;
read S3 objects **from the VPC through the S3 gateway endpoint**. The existing
`logs` interface endpoint lets authorized private clients query CloudWatch.
Do not grant workloads access to delete log groups, trails or archive objects.
Creating this trail requires account-wide CloudTrail and S3/IAM permissions;
check for an existing organization trail before adding a duplicate paid copy.

Verify **delivery**, not merely that logging is configured:

```bash
aws ec2 describe-flow-logs --filter Name=resource-id,Values="$VPC_ID" \
  --query 'FlowLogs[].{Status:FlowLogStatus,Delivery:DeliverLogsStatus,Error:DeliverLogsErrorMessage}'
aws logs filter-log-events --log-group-name "$FLOW_GROUP" --limit 10
aws cloudtrail get-trail-status --name perimeter-audit
# From an authorized host INSIDE the VPC, after delivery:
aws s3 ls "s3://$AUDIT_BUCKET/AWSLogs/$ACCOUNT_ID/CloudTrail/" --recursive
```

Generate the allowed/refused test connections in §8 and a read-only management
call, then check actual records after several minutes. Flow logs are best-effort
metadata, not packet capture; a packet dropped before reaching the VPC produces
no VPC record. CloudTrail management events are **not** application logs, SQL
statement auditing or S3 object data events. Enable those separately for the
services and buckets you actually use, rather than logging the audit bucket
recursively. See [flow-log delivery permissions](https://docs.aws.amazon.com/vpc/latest/userguide/flow-logs-iam-role.html)
and [CloudTrail bucket policies](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/create-s3-bucket-policy-for-cloudtrail.html).

---

## 7b. A secure Ubuntu workload that ships its logs

A workload to prove the design end to end: an **Ubuntu 24.04 LTS** instance in
the app subnet with **no public IP and no SSH key**. You get a shell through
**Session Manager**, which runs over the `ssm`, `ssmmessages` and `ec2messages`
endpoints. Its system logs go to **CloudWatch Logs** through the `logs`
endpoint. The Terraform module builds it by default (`create_ubuntu`).

What makes it secure:

| Layer    | Setting                                                                          |
| -------- | -------------------------------------------------------------------------------- |
| Network  | App subnet, `perimeter-workload-sg`, no public IPv4, no internet route           |
| Access   | No key pair; Session Manager only, so every session is an IAM decision in CloudTrail |
| Instance | IMDSv2 required (hop limit 1), encrypted gp3 root volume                        |
| SSH      | Passwords, keyboard-interactive, root login, agent/TCP/X11 forwarding all off    |
| Kernel   | Reverse-path filtering, no redirects or source routing, martians logged, `kptr`/`dmesg`/ptrace/BPF restricted |
| Host     | `ufw` denies inbound except the allowlist on the allowed ports, so the host repeats the perimeter |
| Identity | Instance role with `AmazonSSMManagedInstanceCore` plus write access to **its own** log group only |

The instance ships `/var/log/auth.log` (SSH and sudo), `syslog`, `kern.log`,
`ufw.log` (host-firewall drops), `cloud-init-output.log` and the
unattended-upgrades log to `/perimeter/perimeter/ubuntu`, one stream per
instance and file. The CloudWatch agent package comes from Amazon's regional S3
bucket **through the S3 gateway endpoint**, so no internet path is needed.

```bash
UBUNTU_GROUP=/perimeter/perimeter/ubuntu
AMI=$(aws ssm get-parameter \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --query Parameter.Value --output text)

aws logs create-log-group --log-group-name "$UBUNTU_GROUP"
aws logs put-retention-policy --log-group-name "$UBUNTU_GROUP" --retention-in-days 30

cat > ec2-trust.json <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}
EOF
aws iam create-role --role-name perimeter-ubuntu --assume-role-policy-document file://ec2-trust.json
aws iam attach-role-policy --role-name perimeter-ubuntu \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
cat > ubuntu-logs.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["logs:CreateLogStream","logs:DescribeLogStreams","logs:PutLogEvents"],
  "Resource":["arn:aws:logs:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:log-group:${UBUNTU_GROUP}","arn:aws:logs:${AWS_DEFAULT_REGION}:${ACCOUNT_ID}:log-group:${UBUNTU_GROUP}:*"]},
 {"Effect":"Allow","Action":"logs:DescribeLogGroups","Resource":"*"}]}
EOF
aws iam put-role-policy --role-name perimeter-ubuntu --policy-name ubuntu-logs \
  --policy-document file://ubuntu-logs.json
aws iam create-instance-profile --instance-profile-name perimeter-ubuntu
aws iam add-role-to-instance-profile --instance-profile-name perimeter-ubuntu --role-name perimeter-ubuntu

cat > ubuntu-cloud-init.yaml <<EOF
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
  - path: /etc/perimeter/cloudwatch-agent.json
    content: |
      {"agent":{"run_as_user":"root"},"logs":{"logs_collected":{"files":{"collect_list":[
        {"file_path":"/var/log/auth.log","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/auth.log"},
        {"file_path":"/var/log/syslog","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/syslog"},
        {"file_path":"/var/log/kern.log","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/kern.log"},
        {"file_path":"/var/log/ufw.log","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/ufw.log"},
        {"file_path":"/var/log/cloud-init-output.log","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/cloud-init-output.log"},
        {"file_path":"/var/log/unattended-upgrades/unattended-upgrades.log","log_group_name":"$UBUNTU_GROUP","log_stream_name":"{instance_id}/unattended-upgrades.log"}]}}}}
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
  - curl -fsSL --retry 10 -o /tmp/cwagent.deb https://amazoncloudwatch-agent-${AWS_DEFAULT_REGION}.s3.${AWS_DEFAULT_REGION}.amazonaws.com/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb
  - dpkg -i -E /tmp/cwagent.deb
  - /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/etc/perimeter/cloudwatch-agent.json
EOF

UBUNTU_ID=$(aws ec2 run-instances --image-id "$AMI" --instance-type t3.micro \
  --subnet-id "$APP_SUBNET" --security-group-ids "$WORKLOAD_SG" \
  --no-associate-public-ip-address \
  --iam-instance-profile Name=perimeter-ubuntu \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeType=gp3,VolumeSize=16,Encrypted=true}' \
  --user-data file://ubuntu-cloud-init.yaml \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=perimeter-ubuntu}]' \
  --query 'Instances[0].InstanceId' --output text)
```

Check it is managed, hardened and logging (allow a few minutes for cloud-init):

```bash
aws ssm describe-instance-information --filters Key=InstanceIds,Values="$UBUNTU_ID" \
  --query 'InstanceInformationList[].PingStatus'          # expect Online
aws ssm start-session --target "$UBUNTU_ID"               # shell with no key, no public IP
#   sudo sshd -T | grep -E 'passwordauth|permitrootlogin'  -> no / no
#   sudo ufw status verbose                                -> deny (incoming)
#   systemctl is-active amazon-cloudwatch-agent            -> active
aws logs describe-log-streams --log-group-name "$UBUNTU_GROUP" \
  --query 'logStreams[].logStreamName'                    # <instance-id>/auth.log, ...
aws logs filter-log-events --log-group-name "$UBUNTU_GROUP" \
  --log-stream-name-prefix "$UBUNTU_ID/auth.log" --limit 5  # your session's sudo lines
```

> **Patching with no internet.** The instance cannot reach the Ubuntu mirrors,
> so `unattended-upgrades` and `apt` have nothing to fetch. Either **replace the
> instance** from the latest Canonical AMI on a schedule (the SSM parameter above
> always points at it; with Terraform, `terraform apply -replace=aws_instance.ubuntu[0]`),
> or give the VPC a private package mirror or an allowlisted proxy and point apt
> at it. Packages such as `auditd` and `fail2ban` need the same mirror. Session
> Manager can also record session transcripts to CloudWatch Logs: set that in
> **Systems Manager ▸ Session Manager ▸ Preferences**.

---

## 8. Verify the perimeter

```bash
# 1. From an ALLOWLISTED source, management/app ports connect:
nc -vz <workload-ip-or-alb-dns> 443        # expect success

# 2. From a NON-allowlisted source (e.g. a cloud shell on a random IP), the same
#    port is refused / times out:
nc -vz <workload-ip-or-alb-dns> 22         # expect fail

# 3. From INSIDE the VPC, service calls resolve PRIVATELY and the open internet is not:
nslookup secretsmanager.us-east-1.amazonaws.com   # -> 10.0.2.x
aws sts get-caller-identity                        # succeeds over PrivateLink
curl -m 5 https://example.com                      # expect timeout (no egress)

# 4. The DB is private only:
dig +short <db>.rds.amazonaws.com                  # -> 10.0.x.x inside VPC only

# 5. The API refuses a caller outside the known networks, even with valid
#    credentials. From a non-allowlisted machine:
aws ec2 describe-vpcs                              # expect an explicit deny
```

A correct build: known sources reach what they should; every other source is
refused; service APIs work from inside and resolve privately; the open internet
is unreachable.

---

## 9. Teardown

Delete in reverse dependency order: RDS → VPC endpoints → instances → NAT/IGW →
route tables → subnets → security groups → prefix list → VPC. Interface endpoints
bill hourly, so remove them first if pausing.

Before deleting the VPC, export any audit evidence you must keep and remove its
flow log (`aws ec2 delete-flow-logs --flow-log-ids <flow-log-id>`). Terminate the
Ubuntu instance (`aws ec2 terminate-instances --instance-ids "$UBUNTU_ID"`) and
remove its instance profile and role. Remove the trail
with `aws cloudtrail delete-trail --name perimeter-audit`, then delete the
delivery role/policy and CloudWatch group only after the retention decision.
The Terraform audit bucket deliberately has `force_destroy = false`: a destroy
fails if retained versions remain. Preserve/migrate the archive, or explicitly
approve deletion of all versions; do not bypass this protection casually. A
retained archive needs a replacement approved S3 endpoint in its read policy
before you remove the old VPC.

---

## Doing it by hand (web console)

Everything in §1–§7 can be built in the **AWS Management Console** with no CLI.
First, **sign in** and set the **Region** (top-right selector) to your target
region — VPC resources are regional, so pick it before you start.

### A. VPC and subnets
1. Open the **VPC** console → **Your VPCs** → **Create VPC**. Choose **VPC only**.
   Name tag `perimeter-vpc`, IPv4 CIDR `10.0.0.0/16`, no IPv6, Tenancy *Default*
   → **Create VPC**.
2. Select the VPC → **Actions ▸ Edit VPC settings** → tick **Enable DNS
   hostnames** (DNS resolution is already on) → **Save**. *(Required for
   interface endpoints and private DNS.)*
3. **Subnets ▸ Create subnet** → VPC `perimeter-vpc`, then add:
   `perimeter-app` (AZ *a*, `10.0.1.0/24`), `perimeter-endpoints`
   (AZ *b*, `10.0.2.0/24`; a second AZ because the database subnet group needs
   two), and — only if you need public ingress —
   `perimeter-ingress` (AZ *a*, `10.0.0.0/24`). **Create subnet**.
   Leave **auto-assign public IPv4 off** on the app and endpoint subnets
   (Subnet ▸ Actions ▸ Edit subnet settings).

### B. Routing
4. **Route tables ▸ Create route table** → name `perimeter-private-rt`, VPC
   `perimeter-vpc`. Open it ▸ **Subnet associations ▸ Edit** → tick the app and
   endpoint subnets ▸ **Save**. It keeps only the local route — no internet path.
5. *(Public ingress subnet only)* **Internet gateways ▸ Create** → attach to the
   VPC. Create `perimeter-ingress-rt`, add route `0.0.0.0/0 → igw-…`, associate
   the ingress subnet.

### C. The allowlist (managed prefix list)
6. VPC console → **Managed prefix lists ▸ Create prefix list** → name
   `perimeter-allowlist`, Max entries `10` (each rule that uses the list counts
   as that many rules toward a security group's quota of 60), Family `IPv4`.
   **Add new entry** per
   row: `203.0.113.0/24` (HQ), `198.51.100.7/32` (VPN), `192.0.2.10/32` (admin)
   → **Create**. *This one object is the perimeter — edit it to change access.*

### D. Security groups that reference the allowlist
7. **EC2** console → **Security Groups ▸ Create security group** → name
   `perimeter-workload-sg`, VPC `perimeter-vpc`. **Inbound rules ▸ Add rule** for
   SSH (22), RDP (3389), HTTPS (443): set **Source = Custom**, then in the search
   box pick the **prefix list `pl-… (perimeter-allowlist)`** (prefix lists appear
   in the source list). **Never choose Anywhere / 0.0.0.0/0.** Create.
8. Create `perimeter-endpoint-sg` with one inbound rule: HTTPS 443, Source =
   Custom `10.0.0.0/16`.
9. *(Public ALB only)* create `perimeter-alb-sg` with 443 Source = prefix list,
   then add a 443 rule to `perimeter-workload-sg` with Source = `perimeter-alb-sg`.

### E. Private service endpoints
10. VPC console → **Endpoints ▸ Create endpoint** → **AWS services**. Search
    `com.amazonaws.<region>.ssm`. VPC `perimeter-vpc`; Subnets = the AZ with
    `perimeter-endpoints`; Security group `perimeter-endpoint-sg`; **Enable DNS
    name = ticked** (this is the private-DNS override) → **Create**. Repeat for
    `ssmmessages, ec2messages, secretsmanager, ecr.api, ecr.dkr, logs, sts, kms,
    monitoring`.
11. For **S3** / **DynamoDB**: Create endpoint → select the service → it shows
    **Gateway** → under **Route tables** tick `perimeter-private-rt` → Create.

### F. Private database (RDS)
12. **EC2 ▸ Security Groups ▸ Create security group** → `perimeter-db-sg`, VPC
    `perimeter-vpc`, one inbound rule: PostgreSQL 5432, Source =
    `perimeter-workload-sg`. Then **RDS** console → **Subnet groups ▸ Create** →
    `perimeter-db`, VPC `perimeter-vpc`, add the app + endpoint subnets.
13. **Databases ▸ Create database** → *Standard create* → engine (e.g. PostgreSQL)
    → **Connectivity**: VPC `perimeter-vpc`, DB subnet group `perimeter-db`,
    **Public access = No**, VPC security group = `perimeter-db-sg` (remove
    default), **Credentials = Managed in AWS Secrets Manager** → **Create**.

### G. Private DNS
14. **Route 53** console → **Hosted zones ▸ Create hosted zone** → Domain
    `internal.perimeter`, **Type = Private hosted zone**, Region + VPC
    `perimeter-vpc` → **Create**. Add A records as needed.

### H. Guardrails
15. **EC2 ▸ Security Groups** → open the VPC's **default** SG → remove all inbound
    and outbound rules.
16. **AWS Config** → enable `restricted-ssh`,
    `vpc-sg-open-only-to-authorized-ports`, `rds-instance-public-access-check`,
    `ec2-instance-no-public-ip`.
17. **Organizations** (management account) → **Policies** → create an SCP denying
    public exposure (the controls listed in §7).
18. **IAM ▸ Policies ▸ Create policy ▸ JSON** → paste the policy from §7 (*Lock
    the console and API to the allowlist*) with your ranges and VPC ID typed in
    → name it `known-networks-only`.
19. Attach it. With Organizations: **Organizations ▸ Policies ▸ Service control
    policies ▸ Create policy**, paste the same JSON, then **Targets ▸ Attach** to
    the OU. Otherwise open each group and role people sign in with → **Add
    permissions ▸ Attach policies**. Try it on one test user first, and keep a
    break-glass role outside it.

### I. Verify in the console
20. **EC2 ▸ Instances ▸ (workload) ▸ Networking** → **no public IPv4**.
21. **EC2 ▸ Security Groups ▸ perimeter-workload-sg ▸ Inbound** → every source is
    the prefix list, none is `0.0.0.0/0`.
22. **VPC ▸ Endpoints** → each shows **Status = Available** with a **DNS names**
    entry.
23. **RDS ▸ (db) ▸ Connectivity & security** → **Publicly accessible = No**,
    endpoint is a private address.
24. Sign in from a network outside the allowlist: the console opens, but every
    page reports that you are not authorized.

---

### J. Logging in the console

1. **CloudWatch ▸ Log groups ▸ Create** → `/perimeter/perimeter/vpc-flow` →
   retention **30 days**. **IAM ▸ Roles ▸ Create ▸ Custom trust policy** → use
   the trust policy in §7a with your account/region; add the delivery policy
   scoped to that group.
2. **VPC ▸ Your VPCs ▸ perimeter-vpc ▸ Flow logs ▸ Create flow log** → filter
   **All**, aggregation **1 minute**, destination **CloudWatch Logs**, select
   that group and role. Confirm delivery succeeds.
3. **S3 ▸ Create bucket** for the audit archive: block **all** public access,
   **Bucket owner enforced**, SSE-S3, versioning enabled. Add §7a's bucket policy
   with your trail ARN, account and S3 endpoint; add lifecycle expiration for
   current and noncurrent versions.
4. **CloudTrail ▸ Trails ▸ Create trail** → `perimeter-audit`, use this bucket,
   **Multi-region**, **Log file validation**, management events **Read + Write**.
   Confirm logging is on and fresh objects arrive. Keep reader IAM permissions
   separate from logging administration.

### K. The secure Ubuntu instance in the console

1. **CloudWatch ▸ Log groups ▸ Create** → `/perimeter/perimeter/ubuntu`,
   retention **30 days**.
2. **IAM ▸ Roles ▸ Create role** → trusted entity **AWS service ▸ EC2** → attach
   `AmazonSSMManagedInstanceCore` → name `perimeter-ubuntu`. Open the role ▸
   **Add permissions ▸ Create inline policy ▸ JSON** → paste `ubuntu-logs.json`
   from §7b (write access to that one log group).
3. **EC2 ▸ Launch instance** → name `perimeter-ubuntu`; **Ubuntu Server 24.04
   LTS** (Canonical); `t3.micro`; **Key pair: Proceed without a key pair**.
   **Network settings ▸ Edit**: VPC `perimeter-vpc`, subnet `perimeter-app`,
   **Auto-assign public IP: Disable**, existing security group
   `perimeter-workload-sg`. **Storage**: gp3, **Encrypted**.
4. **Advanced details**: IAM instance profile `perimeter-ubuntu`; **Metadata
   version: V2 only (token required)**, hop limit `1`; **User data**: paste the
   `ubuntu-cloud-init.yaml` from §7b with your region, log group and ranges typed
   in → **Launch instance**.
5. After a few minutes: **Systems Manager ▸ Fleet Manager** shows it **Online**;
   **Session Manager ▸ Start session** opens a shell; **CloudWatch ▸ Log groups ▸
   /perimeter/perimeter/ubuntu** has an `auth.log` stream per instance.

---

## Build it with Terraform

The same baseline as a Terraform module, in [`terraform/`](terraform/). The
allowlist is one variable, `allowlist`. It feeds the managed prefix list that
every ingress rule references and the policy that gates the console and API,
so changing access is one edit and one `terraform apply`.

```bash
cd aws/terraform
cp terraform.tfvars.example terraform.tfvars     # then put your real ranges in it
terraform init
terraform plan                                    # read it before you apply
terraform apply
```

```hcl
# terraform.tfvars: the only place the known networks are defined
allowlist = [
  { cidr = "203.0.113.0/24", description = "HQ office" },
  { cidr = "198.51.100.7/32", description = "Corp VPN egress" },
  { cidr = "192.0.2.10/32", description = "On-call admin" },
]
```

The list takes **one network or more**. To admit a network, add a line; to
remove one, delete its line; then `terraform plan` and `terraform apply`. The
prefix list, the console/API policy and the Ubuntu host firewall all change
together. An empty list or a `/0` entry is refused at plan time.

| Part of this guide                  | In the module                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| §1–§2 VPC, subnets, routing         | Yes. Private subnets in two AZs, with no internet gateway                     |
| §3–§4 Allowlist and security groups | Yes. One prefix list, and every ingress rule points at it                     |
| §5 Private service access           | Yes. Interface and gateway endpoints; the database is opt-in (`create_database`) |
| §6 Private DNS                      | Yes (`private_zone_name`)                                                    |
| §7 Guardrails                       | The default security group is emptied. SCPs and Config rules stay manual      |
| §7 Console and API                  | The policy is created but **not attached**, because attaching it can lock you out |
| §7a Logging                         | On by default: VPC Flow Logs, delivery IAM, encrypted/versioned S3 and multi-region CloudTrail |
| §7b Secure Ubuntu                   | On by default (`create_ubuntu`): hardened Ubuntu 24.04, Session Manager, logs to CloudWatch |
| Public ingress subnet and ALB       | No. The module builds the VPN-only variant                                    |

**Files**

- [`versions.tf`](terraform/versions.tf): Terraform and provider versions
- [`variables.tf`](terraform/variables.tf): every input, starting with the allowlist
- [`main.tf`](terraform/main.tf): the network, allowlist, endpoints and database
- [`logging.tf`](terraform/logging.tf): log destinations, retention and delivery permissions
- [`ubuntu.tf`](terraform/ubuntu.tf): the secure Ubuntu instance, its cloud-init hardening and log shipping
- [`outputs.tf`](terraform/outputs.tf): IDs and addresses for your own workloads
- [`terraform.tfvars.example`](terraform/terraform.tfvars.example): a starting point for your values

> **Check before you apply.** Validated with Terraform 1.13.5 and
> `hashicorp/aws` 6.75.0; logging's mocked plan tests also pass. It has **not**
> been applied to a live account. Run `terraform validate`, read the plan and
> test delivery in a sandbox. State is local unless you add a backend.

Run `terraform test` with Terraform **1.7+** for the tests in
[`tests/logging.tftest.hcl`](terraform/tests/logging.tftest.hcl). They use mock
providers, check defaults/disabled logging/invalid retention, the Ubuntu
instance's hardening and log wiring, and a one-network allowlist, and create no
cloud resources. They do not prove live log delivery or real IAM permissions.

---

## What it costs

The network itself is free: the VPC, subnets, route tables, security groups,
the prefix list and the S3 and DynamoDB gateway endpoints carry no charge. What
you pay for is each private door you open.

| Component                                | List price                    | About per month |
| ---------------------------------------- | ----------------------------- | --------------- |
| Interface endpoint, each, per AZ         | $0.01/hour + $0.01/GB         | $7.30           |
| The ten interface endpoints in §5        | Ten of the above              | $73             |
| Site-to-Site VPN connection              | $0.05/hour                    | $36.50          |
| RDS `db.t3.micro` PostgreSQL with 20 GB  | $0.018/hour + $0.115/GB-month | $15.44          |
| Secrets Manager secret (the DB password) | $0.40/month                   | $0.40           |
| Ubuntu `t3.micro` with 16 GB gp3 (§7b)   | $0.0104/hour + $0.08/GB-month | $8.87           |
| VPC Flow Logs / CloudWatch Logs          | Log ingestion and retained GB; querying is extra | By usage |
| CloudTrail management trail / S3 archive | First management-event copy has no trail delivery charge; extra copies and S3 storage/requests bill | By usage |

Built as written, the baseline is about $125 a month before traffic and
compute **and logging usage**, and the interface endpoints are most of that. Create only the
endpoints your workloads actually call: each one you leave out saves $7.30 a
month, and each extra AZ you place them in adds the same again.

> List prices in US dollars for US East (N. Virginia), checked in December 2026 and
> shown at 730 hours a month. Data transfer, storage and compute come on top.
> Prices change and differ by region, so confirm with the
> [AWS Pricing Calculator](https://calculator.aws/) before you budget.

---

## If you get locked out

An allowlist with no bastion has one predictable failure. The address you
connect from changes (the office ISP renumbers, the VPN egress moves, someone
removes the wrong range) and the perimeter keeps out the people who run it.
Plan the way back in before you need it.

**Before it happens**

- Keep at least two independent ranges in the allowlist, such as the office and
  the VPN egress, so one changing does not strand you.
- Keep a route to your workloads that does not depend on the allowlist: **Session Manager**, which works through the `ssm` endpoints from §5.
- Keep one identity outside the console and API restriction: the `perimeter-break-glass` role. Give
  it strong MFA and alert on every use.
- Know how to see what changed and put it back: a prefix list keeps numbered versions you can restore.

### You can reach the console, but not your workloads

Your address is no longer in the prefix list. Add it, or roll the list back:

```bash
# What is in the list now, and which version is it?
aws ec2 get-managed-prefix-list-entries --prefix-list-id "$ALLOWLIST_ID"
VERSION=$(aws ec2 describe-managed-prefix-lists --prefix-list-ids "$ALLOWLIST_ID" \
  --query 'PrefixLists[0].Version' --output text)

# Add the address you are on now
aws ec2 modify-managed-prefix-list --prefix-list-id "$ALLOWLIST_ID" \
  --current-version "$VERSION" \
  --add-entries Cidr=<your-current-ip>/32,Description="temporary: recovery"

# Or restore an earlier version of the whole list
aws ec2 restore-managed-prefix-list-version --prefix-list-id "$ALLOWLIST_ID" \
  --previous-version <last-good-version> --current-version "$VERSION"
```

In the console: **VPC ▸ Managed prefix lists ▸** select the list **▸ Entries ▸
Modify prefix list**. Remove the temporary entry once the permanent range is in.

### You need a shell on a workload right now

Session Manager does not use the security group's inbound rules. The agent on
the instance dials out through the `ssm` endpoints, so it works whatever the
allowlist says:

```bash
aws ssm start-session --target <instance-id>
```

The instance needs an instance profile with `AmazonSSMManagedInstanceCore`, and
your machine needs the Session Manager plugin. In the console: **EC2 ▸
Instances ▸** select the instance **▸ Connect ▸ Session Manager**.

### The console and API refuse you too

The deny policy from §7 does not cover the address you are on. In order of
preference:

1. Assume the `perimeter-break-glass` role, which the policy exempts, and fix
   the allowlist or the policy.
2. If the policy is a service control policy, sign in to the organization's
   **management account**. Service control policies never apply to it. Then
   correct the policy or detach it:

   ```bash
   aws organizations detach-policy --policy-id "$SCP_ID" --target-id <ou-or-account-id>
   ```

3. If it is an IAM policy in a standalone account, sign in as the account's
   **root user**. Identity policies do not bind root. Detach the policy from
   the group, fix it, and stop using root again.

---

## Checklist

- [ ] VPC has DNS support **and** hostnames enabled.
- [ ] One **managed prefix list** holds the entire known allowlist.
- [ ] Every ingress rule references the prefix list — **zero** `0.0.0.0/0` rules.
- [ ] App/endpoint subnets have no public IPs and no internet route (NAT/IGW only on ingress subnet, or none in the VPN-only variant).
- [ ] Interface endpoints created with private DNS for every service in use; S3/DynamoDB gateway endpoints on the private route table.
- [ ] RDS `--no-publicly-accessible`, in private subnets.
- [ ] Default SG emptied; SCP/Config rules forbid public exposure.
- [ ] VPC Flow Logs deliver accepted/rejected traffic; CloudTrail management events reach the private, encrypted archive with retention configured.
- [ ] The Ubuntu instance has no public IP or key pair, requires IMDSv2, is Online in Session Manager, and its `auth.log` stream arrives in `/perimeter/perimeter/ubuntu`.
- [ ] Log readers are authorized separately from administrators; retained audit evidence is preserved before teardown.
- [ ] Console and API calls are denied outside the allowlist and the VPC (SCP or IAM deny), with a tested break-glass role.
- [ ] The way back in is tested: a second allowlisted range, Session Manager, and the break-glass role.
- [ ] Verification §8 passes from both an allowlisted and a non-allowlisted source.

---

## Trademarks

"AWS" and the AWS "smile" logo are trademarks of Amazon.com, Inc. or its
affiliates. The badge in this document is a simplified, stylized representation
used only to identify the platform this guide targets — it is **not** an official
Amazon asset. For official brand assets and the conditions for their use, see the
AWS Trademark / Brand Guidelines.
