# The firewall and egress control (section 4 of ../public-edge.md). Optional:
# built only when create_egress is true. Without it the app can still reach
# Google APIs and your own private services, which the baseline already allows.

locals {
  egress_count = var.create_egress ? 1 : 0
}

resource "google_compute_network_firewall_policy" "edge" {
  count = local.egress_count

  name        = "fp-edge"
  description = "Approved internet destinations for ${var.name}-app"
}

# The one egress allow. Firewall policy rules cannot be aimed at Cloud Run with
# tags, so it is limited by source range to the subnet Cloud Run sends from.
# Hostname rules need the Cloud NGFW Standard tier, which bills by traffic.
resource "google_compute_network_firewall_policy_rule" "allow_fqdns" {
  count = local.egress_count

  firewall_policy = google_compute_network_firewall_policy.edge[0].name
  priority        = 1000
  rule_name       = "allow-egress-approved-fqdns"
  description     = "App subnet to approved hostnames on tcp:443"
  direction       = "EGRESS"
  action          = "allow"
  enable_logging  = true

  match {
    src_ip_ranges = [var.subnet_cidr]
    dest_fqdns    = var.egress_allowed_fqdns

    layer4_configs {
      ip_protocol = "tcp"
      ports       = ["443"]
    }
  }

  lifecycle {
    precondition {
      condition     = length(var.egress_allowed_fqdns) > 0
      error_message = "create_egress needs at least one hostname in egress_allowed_fqdns. A rule with no destination would allow tcp:443 to the whole internet."
    }
  }
}

# The association is what puts the policy in force on the network. Whether it
# is consulted before the baseline's deny-all-egress rule is a setting of the
# network itself, which belongs to the baseline module: set its
# firewall_policy_enforcement_order variable to BEFORE_CLASSIC_FIREWALL.
resource "google_compute_network_firewall_policy_association" "edge" {
  count = local.egress_count

  name              = "fp-edge-net"
  firewall_policy   = google_compute_network_firewall_policy.edge[0].name
  attachment_target = local.network_id
}

# The approved destinations are on the internet and nothing in the baseline
# has a public address, so they are reached through Cloud NAT.
resource "google_compute_router" "edge" {
  count = local.egress_count

  name    = "cr-edge"
  region  = var.region
  network = local.network_id
}

# For the app subnet only: no other subnet gains a way out.
resource "google_compute_router_nat" "edge" {
  count = local.egress_count

  name                               = "nat-edge"
  region                             = var.region
  router                             = google_compute_router.edge[0].name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"

  subnetwork {
    name                    = local.subnet_id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }

  log_config {
    enable = true
    filter = "ALL"
  }
}
