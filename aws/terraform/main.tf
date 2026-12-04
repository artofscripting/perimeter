# AWS private baseline: one VPC, one allowlist, every service reached privately.
# Mirrors sections 1 to 7 of ../README.md.

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
}

# ------------------------------------------------------------------ network
resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true # both DNS settings are required for interface
  enable_dns_hostnames = true # endpoints and their private DNS names

  tags = { Name = "${var.name}-vpc" }
}

resource "aws_subnet" "app" {
  vpc_id            = aws_vpc.this.id
  cidr_block        = var.app_subnet_cidr
  availability_zone = local.azs[0]

  tags = { Name = "${var.name}-app" }
}

# A second availability zone: a database subnet group has to span two.
resource "aws_subnet" "endpoints" {
  vpc_id            = aws_vpc.this.id
  cidr_block        = var.endpoint_subnet_cidr
  availability_zone = local.azs[1]

  tags = { Name = "${var.name}-endpoints" }
}

# No 0.0.0.0/0 route and no internet gateway: nothing here has a path out.
resource "aws_route_table" "private" {
  vpc_id = aws_vpc.this.id

  tags = { Name = "${var.name}-private-rt" }
}

resource "aws_route_table_association" "app" {
  subnet_id      = aws_subnet.app.id
  route_table_id = aws_route_table.private.id
}

resource "aws_route_table_association" "endpoints" {
  subnet_id      = aws_subnet.endpoints.id
  route_table_id = aws_route_table.private.id
}

# Adopt the VPC's default security group and leave it with no rules, so
# nothing can land on an open group by accident.
resource "aws_default_security_group" "locked" {
  vpc_id = aws_vpc.this.id

  tags = { Name = "${var.name}-default-locked" }
}

# ------------------------------------------------------------------ the allowlist
# The one object that defines the perimeter. Every ingress rule points at it.
resource "aws_ec2_managed_prefix_list" "allowlist" {
  name           = "${var.name}-allowlist"
  address_family = "IPv4"
  max_entries    = var.allowlist_max_entries

  dynamic "entry" {
    for_each = var.allowlist
    content {
      cidr        = entry.value.cidr
      description = entry.value.description
    }
  }

  lifecycle {
    precondition {
      condition     = length(var.allowlist) <= var.allowlist_max_entries
      error_message = "The allowlist has more entries than allowlist_max_entries allows."
    }
  }
}

# ------------------------------------------------------------------ security groups
resource "aws_security_group" "workload" {
  name        = "${var.name}-workload-sg"
  description = "Private workloads, reachable from the allowlist only"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${var.name}-workload-sg" }
}

# One rule per port, each sourced from the prefix list. Never a raw CIDR.
resource "aws_vpc_security_group_ingress_rule" "workload_from_allowlist" {
  for_each = toset([for p in var.allowed_ports : tostring(p)])

  security_group_id = aws_security_group.workload.id
  description       = "TCP ${each.value} from the allowlist"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
  prefix_list_id    = aws_ec2_managed_prefix_list.allowlist.id
}

# Terraform removes the default allow-all egress rule, so say what is allowed:
# anything inside the VPC (endpoints, database, other workloads) ...
resource "aws_vpc_security_group_egress_rule" "workload_to_vpc" {
  security_group_id = aws_security_group.workload.id
  description       = "Inside the VPC only"
  ip_protocol       = "-1"
  cidr_ipv4         = aws_vpc.this.cidr_block
}

# ... and S3 and DynamoDB through their gateway endpoints.
resource "aws_vpc_security_group_egress_rule" "workload_to_gateway_endpoints" {
  for_each = aws_vpc_endpoint.gateway

  security_group_id = aws_security_group.workload.id
  description       = "HTTPS to ${each.key} through its gateway endpoint"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = each.value.prefix_list_id
}

resource "aws_security_group" "endpoints" {
  name        = "${var.name}-endpoint-sg"
  description = "Interface endpoints, HTTPS from inside the VPC"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${var.name}-endpoint-sg" }
}

resource "aws_vpc_security_group_ingress_rule" "endpoints_from_vpc" {
  security_group_id = aws_security_group.endpoints.id
  description       = "HTTPS from inside the VPC"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = aws_vpc.this.cidr_block
}

# ------------------------------------------------------------------ private access to AWS services
# Interface endpoints (PrivateLink): a private address in the endpoint subnet,
# with private DNS so the normal service hostname resolves to it.
resource "aws_vpc_endpoint" "interface" {
  for_each = toset(var.interface_endpoints)

  vpc_id              = aws_vpc.this.id
  service_name        = "com.amazonaws.${var.region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = [aws_subnet.endpoints.id]
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true

  tags = { Name = "${var.name}-endpoint-${each.value}" }
}

# Gateway endpoints (free): S3 and DynamoDB, added as routes.
resource "aws_vpc_endpoint" "gateway" {
  for_each = toset(["s3", "dynamodb"])

  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.region}.${each.value}"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]

  tags = { Name = "${var.name}-endpoint-${each.value}" }
}

# ------------------------------------------------------------------ private DNS
resource "aws_route53_zone" "internal" {
  count = var.private_zone_name == null ? 0 : 1

  name = var.private_zone_name

  vpc {
    vpc_id = aws_vpc.this.id
  }
}

# ------------------------------------------------------------------ private database (optional)
resource "aws_security_group" "database" {
  count = var.create_database ? 1 : 0

  name        = "${var.name}-db-sg"
  description = "Private database, PostgreSQL from the workloads only"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${var.name}-db-sg" }
}

resource "aws_vpc_security_group_ingress_rule" "database_from_workloads" {
  count = var.create_database ? 1 : 0

  security_group_id            = aws_security_group.database[0].id
  description                  = "PostgreSQL from the workload security group"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.workload.id
}

resource "aws_db_subnet_group" "this" {
  count = var.create_database ? 1 : 0

  name       = "${var.name}-db"
  subnet_ids = [aws_subnet.app.id, aws_subnet.endpoints.id]
}

resource "aws_db_instance" "this" {
  count = var.create_database ? 1 : 0

  identifier                  = "${var.name}-db"
  engine                      = "postgres"
  instance_class              = "db.t3.micro"
  allocated_storage           = 20
  storage_encrypted           = true
  username                    = "dbadmin"
  manage_master_user_password = true # the password lives in Secrets Manager, not in state
  db_subnet_group_name        = aws_db_subnet_group.this[0].name
  vpc_security_group_ids      = [aws_security_group.database[0].id]
  publicly_accessible         = false
  skip_final_snapshot         = true # a reference build: set this to false for anything you keep
}

# ------------------------------------------------------------------ console and API
# IAM cannot reference a prefix list, so the same variable feeds this policy.
# It is created but NOT attached. Attaching it can lock you out, so do that by
# hand once the break-glass role exists: see "Lock the console and API to the
# allowlist" in the guide.
data "aws_iam_policy_document" "known_networks_only" {
  statement {
    sid       = "DenyOutsideKnownNetworks"
    effect    = "Deny"
    actions   = ["*"]
    resources = ["*"]

    # The deny applies only when every condition holds, so a request escapes it
    # by coming from the allowlist ...
    condition {
      test     = "NotIpAddressIfExists"
      variable = "aws:SourceIp"
      values   = [for e in var.allowlist : e.cidr]
    }

    # ... or from inside this VPC through its endpoints ...
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:SourceVpc"
      values   = [aws_vpc.this.id]
    }

    # ... or from an AWS service acting on your behalf ...
    condition {
      test     = "BoolIfExists"
      variable = "aws:ViaAWSService"
      values   = ["false"]
    }

    # ... or as a service-linked role or the break-glass role.
    condition {
      test     = "ArnNotLikeIfExists"
      variable = "aws:PrincipalArn"
      values = [
        "arn:aws:iam::*:role/aws-service-role/*",
        "arn:aws:iam::*:role/${var.break_glass_role_name}",
      ]
    }
  }
}

resource "aws_iam_policy" "known_networks_only" {
  name        = "${var.name}-known-networks-only"
  description = "Deny API calls from outside the allowlist or the VPC"
  policy      = data.aws_iam_policy_document.known_networks_only.json
}
