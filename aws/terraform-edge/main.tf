# AWS public edge: an edge VPC in front of the private baseline, holding the
# only internet-facing listener. Mirrors sections 1 to 3 of ../public-edge.md.
# Section 4 is in waf.tf, section 5 in firewall.tf, section 6 in cloudfront.tf
# and "Enable edge logging" in logging.tf.

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_caller_identity" "this" {}
data "aws_partition" "this" {}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)

  # Two CIDRs overlap when they name the same network once both are cut to the
  # shorter of the two prefix lengths.
  shorter_prefix = min(tonumber(split("/", var.edge_vpc_cidr)[1]), tonumber(split("/", var.app_vpc_cidr)[1]))
  cidrs_overlap  = cidrhost("${split("/", var.edge_vpc_cidr)[0]}/${local.shorter_prefix}", 0) == cidrhost("${split("/", var.app_vpc_cidr)[0]}/${local.shorter_prefix}", 0)

  # Name of the header CloudFront adds to every origin request (section 6).
  origin_secret_header = "X-Edge-Secret"
}

# ------------------------------------------------------------------ §1 edge VPC
resource "aws_vpc" "edge" {
  cidr_block           = var.edge_vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "${var.name}-edge" }
}

# Two public subnets in two availability zones: the load balancer needs both.
resource "aws_subnet" "public" {
  count = 2

  vpc_id            = aws_vpc.edge.id
  cidr_block        = var.public_subnet_cidrs[count.index]
  availability_zone = local.azs[count.index]

  # Nothing launched here gets a public address by default. The load balancer
  # is internet-facing because of its scheme, not because of this setting.
  map_public_ip_on_launch = false

  tags = { Name = "${var.name}-edge-public-${count.index + 1}" }
}

# Reserved for the Network Firewall endpoint. The subnet itself is free, so it
# exists either way and turning the firewall on later needs no re-addressing.
resource "aws_subnet" "firewall" {
  vpc_id            = aws_vpc.edge.id
  cidr_block        = var.firewall_subnet_cidr
  availability_zone = local.azs[0]

  tags = { Name = "${var.name}-edge-firewall" }
}

resource "aws_internet_gateway" "edge" {
  vpc_id = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-igw" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-public-rt" }
}

resource "aws_route_table_association" "public" {
  count = 2

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# The public subnets' way out. Without the firewall it is the internet gateway.
# With it, traffic goes to the firewall endpoint first (section 5), and
# firewall.tf adds the matching route for the way back in.
resource "aws_route" "public_default" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = var.create_network_firewall ? null : aws_internet_gateway.edge.id
  vpc_endpoint_id        = var.create_network_firewall ? local.firewall_endpoint_id : null
}

# Adopt the VPC's default security group and leave it with no rules, as the
# baseline does.
resource "aws_default_security_group" "locked" {
  vpc_id = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-default-locked" }
}

# ------------------------------------------------------------------ §2 peering
# Both VPCs are in the same account and region, so the request can be accepted
# in the same step.
resource "aws_vpc_peering_connection" "app" {
  vpc_id      = aws_vpc.edge.id
  peer_vpc_id = var.app_vpc_id
  auto_accept = true

  tags = { Name = "${var.name}-edge-to-app" }

  lifecycle {
    precondition {
      condition     = !local.cidrs_overlap
      error_message = "edge_vpc_cidr overlaps app_vpc_cidr. Peered VPCs need separate address ranges."
    }
  }
}

# Routes both ways. Edge to app ...
resource "aws_route" "edge_to_app" {
  route_table_id            = aws_route_table.public.id
  destination_cidr_block    = var.app_vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection.app.id
}

# ... and app back to edge. This is the only change to the baseline's routing:
# it reaches the edge VPC's range and nothing beyond it. The baseline still has
# no route to the internet.
resource "aws_route" "app_to_edge" {
  for_each = toset(var.app_route_table_ids)

  route_table_id            = each.value
  destination_cidr_block    = var.edge_vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection.app.id
}

# ------------------------------------------------------------------ §3 web gateway
# The guide opens this group to 0.0.0.0/0 in section 3 and narrows it in
# section 6. Terraform builds the end state directly, so the open rule never
# exists: the only source is AWS's own list of CloudFront origin-facing
# addresses.
data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "alb" {
  name        = "${var.name}-edge-alb-sg"
  description = "Public load balancer, reachable from CloudFront only"
  vpc_id      = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-alb-sg" }
}

# This prefix list counts as 55 rules toward the group's quota (60 by default),
# so keep this group for the load balancer alone.
resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudfront" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from CloudFront origin-facing addresses"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
}

# Terraform removes the default allow-all egress rule. The load balancer only
# ever needs to reach the app, for requests and health checks.
resource "aws_vpc_security_group_egress_rule" "alb_to_app" {
  security_group_id = aws_security_group.alb.id
  description       = "App port in the baseline VPC only"
  ip_protocol       = "tcp"
  from_port         = var.app_port
  to_port           = var.app_port
  cidr_ipv4         = var.app_vpc_cidr
}

resource "aws_lb" "edge" {
  name               = "${var.name}-alb"
  load_balancer_type = "application"
  internal           = false # internet-facing: the one public listener in the design
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.alb.id]

  drop_invalid_header_fields = true
  enable_deletion_protection = false # a reference build: set this to true for anything you keep

  # Access logs, from "Enable edge logging" in the guide. See logging.tf.
  dynamic "access_logs" {
    for_each = var.enable_logging ? [1] : []
    content {
      bucket  = aws_s3_bucket.alb_logs[0].id
      prefix  = "alb"
      enabled = true
    }
  }

  tags = { Name = "${var.name}-alb" }

  # The load balancer needs its way out before it is created, and it writes a
  # test object to the bucket, which fails without the delivery policy.
  depends_on = [aws_internet_gateway.edge, aws_s3_bucket_policy.alb_logs]
}

# Targets are registered by IP address because they live in the peered VPC.
resource "aws_lb_target_group" "app" {
  name        = "${var.name}-tg"
  protocol    = "HTTPS"
  port        = var.app_port
  vpc_id      = aws_vpc.edge.id
  target_type = "ip"

  health_check {
    protocol = "HTTPS"
    path     = var.health_check_path
    matcher  = "200"
  }
}

resource "aws_lb_target_group_attachment" "app" {
  for_each = toset(var.app_private_ips)

  target_group_arn  = aws_lb_target_group.app.arn
  target_id         = each.value
  port              = var.app_port
  availability_zone = "all" # required for an address outside the target group's VPC
}

# Section 6, lock 1 of 2. Every request is refused with 403 by default ...
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.edge.arn
  protocol          = "HTTPS"
  port              = 443
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06" # TLS 1.2 and 1.3 only
  certificate_arn   = var.alb_certificate_arn

  default_action {
    type = "fixed-response"

    fixed_response {
      status_code  = "403"
      content_type = "text/plain"
      message_body = "Forbidden"
    }
  }
}

# ... and forwarded only when it carries the secret header that CloudFront
# adds. A request sent straight to the load balancer's own DNS name does not
# have it.
#
# Login at the edge ("Public apps that need authentication" in the guide) is
# not built here. To add it, put an authenticate-oidc or authenticate-cognito
# action before the forward action in this rule, so the header is still
# required first.
resource "aws_lb_listener_rule" "from_cloudfront" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  condition {
    http_header {
      http_header_name = local.origin_secret_header
      values           = [random_password.origin_secret.result]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }
}

# In the baseline VPC: the app accepts its port from the load balancer's
# security group, not from an address range. The baseline's own rules (the
# allowlist) stay as they are.
resource "aws_vpc_security_group_ingress_rule" "app_from_alb" {
  security_group_id            = var.app_security_group_id
  description                  = "App port from the edge load balancer only"
  ip_protocol                  = "tcp"
  from_port                    = var.app_port
  to_port                      = var.app_port
  referenced_security_group_id = aws_security_group.alb.id

  # A group in a peered VPC can only be referenced once the peering is active.
  depends_on = [aws_vpc_peering_connection.app]
}
