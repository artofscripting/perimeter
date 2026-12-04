# §5 The network firewall (optional): AWS Network Firewall with a domain
# allowlist, between the internet gateway and the public subnets. Nothing in
# this file exists unless create_network_firewall is true.
#
# The routing is AWS's "distributed" inspection pattern:
#
#   internet gateway --(edge route table: public subnets -> firewall)--> firewall endpoint
#   public subnets   --(default route -> firewall, in main.tf)---------> firewall endpoint
#   firewall subnet  --(default route -> internet gateway)-------------> internet
#
# so traffic is inspected in both directions and each connection crosses the
# same endpoint both ways.

locals {
  # The firewall puts one endpoint in its subnet. Routes point at that.
  firewall_endpoint_id = var.create_network_firewall ? one(aws_networkfirewall_firewall.edge[0].firewall_status[0].sync_states).attachment[0].endpoint_id : null
}

# Outbound HTTP and TLS connections are allowed only to the listed domains,
# matched on the Host header and the TLS server name. Connections that arrive
# from CloudFront for the load balancer are inbound, so the list does not
# apply to them. Other outbound protocols are not covered by a domain list:
# add stateful rules for them if anything in the edge VPC can originate them.
resource "aws_networkfirewall_rule_group" "egress_allow" {
  count = var.create_network_firewall ? 1 : 0

  name     = "${var.name}-egress-allow"
  type     = "STATEFUL"
  capacity = 100

  rule_group {
    rule_variables {
      ip_sets {
        key = "HOME_NET"
        ip_set {
          definition = [var.edge_vpc_cidr, var.app_vpc_cidr]
        }
      }
    }

    rules_source {
      rules_source_list {
        generated_rules_type = "ALLOWLIST"
        target_types         = ["TLS_SNI", "HTTP_HOST"]
        targets              = var.egress_allowed_domains
      }
    }
  }

  lifecycle {
    precondition {
      condition     = length(var.egress_allowed_domains) > 0
      error_message = "egress_allowed_domains cannot be empty when create_network_firewall is true."
    }
  }
}

resource "aws_networkfirewall_firewall_policy" "edge" {
  count = var.create_network_firewall ? 1 : 0

  name = "${var.name}-edge-policy"

  firewall_policy {
    # Send everything to the stateful engine, where the domain list is.
    stateless_default_actions          = ["aws:forward_to_sfe"]
    stateless_fragment_default_actions = ["aws:forward_to_sfe"]

    stateful_rule_group_reference {
      resource_arn = aws_networkfirewall_rule_group.egress_allow[0].arn
    }
  }
}

# One endpoint in one availability zone, as in the guide. Each endpoint bills
# by the hour, so a second zone doubles the largest cost of the edge. The
# price of one is that the second public subnet crosses zones to be inspected
# and loses its path if the first zone fails.
resource "aws_networkfirewall_firewall" "edge" {
  count = var.create_network_firewall ? 1 : 0

  name                = "${var.name}-edge-firewall"
  firewall_policy_arn = aws_networkfirewall_firewall_policy.edge[0].arn
  vpc_id              = aws_vpc.edge.id
  delete_protection   = false # a reference build: set this to true for anything you keep

  subnet_mapping {
    subnet_id = aws_subnet.firewall.id
  }

  tags = { Name = "${var.name}-edge-firewall" }
}

# ------------------------------------------------------------------ inspection routing
# Out: the firewall subnet is the only one with a route straight to the
# internet gateway.
resource "aws_route_table" "firewall" {
  count = var.create_network_firewall ? 1 : 0

  vpc_id = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-firewall-rt" }
}

resource "aws_route" "firewall_default" {
  count = var.create_network_firewall ? 1 : 0

  route_table_id         = aws_route_table.firewall[0].id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.edge.id
}

resource "aws_route_table_association" "firewall" {
  count = var.create_network_firewall ? 1 : 0

  subnet_id      = aws_subnet.firewall.id
  route_table_id = aws_route_table.firewall[0].id
}

# In: a route table attached to the internet gateway itself (an edge
# association) sends traffic for the public subnets to the firewall first.
resource "aws_route_table" "igw_ingress" {
  count = var.create_network_firewall ? 1 : 0

  vpc_id = aws_vpc.edge.id

  tags = { Name = "${var.name}-edge-igw-ingress-rt" }
}

resource "aws_route" "igw_to_public" {
  count = var.create_network_firewall ? 2 : 0

  route_table_id         = aws_route_table.igw_ingress[0].id
  destination_cidr_block = var.public_subnet_cidrs[count.index]
  vpc_endpoint_id        = local.firewall_endpoint_id
}

resource "aws_route_table_association" "igw_ingress" {
  count = var.create_network_firewall ? 1 : 0

  gateway_id     = aws_internet_gateway.edge.id
  route_table_id = aws_route_table.igw_ingress[0].id

  # Attach only when both routes are in place, or inbound traffic would skip
  # the firewall while its replies go through it.
  depends_on = [aws_route.igw_to_public]
}

# ------------------------------------------------------------------ NAT gateway
# The inspected way out for workloads without a public address. It sits in the
# first public subnet, so what it sends follows that subnet's default route
# through the firewall.
#
# To use it, send a private subnet's default route to this gateway. That has
# to be a subnet attached to this VPC: AWS does not carry traffic for the
# internet across a VPC peering connection, so the app in the baseline VPC
# cannot use this gateway over the peering from section 2. Reaching it from
# the baseline takes a Transit Gateway, which the guide names as the next step
# up from peering.
resource "aws_eip" "nat" {
  count = var.create_network_firewall ? 1 : 0

  domain = "vpc"

  tags = { Name = "${var.name}-edge-nat" }
}

resource "aws_nat_gateway" "edge" {
  count = var.create_network_firewall ? 1 : 0

  allocation_id = aws_eip.nat[0].id
  subnet_id     = aws_subnet.public[0].id

  tags = { Name = "${var.name}-edge-nat" }

  depends_on = [aws_internet_gateway.edge]
}
