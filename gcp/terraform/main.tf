# Google Cloud private baseline: one VPC, one allowlist, every service reached
# privately. Mirrors sections 1 to 6 of ../README.md.

locals {
  restricted_vip = "199.36.153.4/30" # restricted.googleapis.com
  services_range = "${var.services_range_address}/16"
}

# ------------------------------------------------------------------ network
# Custom mode: no default subnets and no default-open rules.
resource "google_compute_network" "this" {
  name                    = "net-${var.name}"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"

  # Whether a network firewall policy is read before or after the rules below.
  # The public-edge module needs it before: see var.firewall_policy_enforcement_order.
  network_firewall_policy_enforcement_order = var.firewall_policy_enforcement_order
}

resource "google_compute_subnetwork" "app" {
  name                     = "snet-app"
  region                   = var.region
  network                  = google_compute_network.this.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true # VMs with no external IP can still reach Google APIs

  log_config {
    aggregation_interval = "INTERVAL_5_SEC"
    flow_sampling        = var.flow_log_sampling
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

# ------------------------------------------------------------------ firewall
# Explicit low-priority denies in both directions, so intent is auditable.
resource "google_compute_firewall" "deny_all_ingress" {
  name          = "deny-all-ingress"
  network       = google_compute_network.this.id
  direction     = "INGRESS"
  priority      = 65534
  source_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "deny_all_egress" {
  name               = "deny-all-egress"
  network            = google_compute_network.this.id
  direction          = "EGRESS"
  priority           = 65534
  destination_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# The allowlist. This is the only ingress rule that trusts an outside source.
resource "google_compute_firewall" "allow_allowlist" {
  name          = "allow-allowlist-mgmt"
  network       = google_compute_network.this.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = var.allowlist
  target_tags   = [var.workload_tag]

  allow {
    protocol = "tcp"
    ports    = var.allowed_ports
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_internal" {
  name          = "allow-internal"
  network       = google_compute_network.this.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = [var.internal_range]

  allow {
    protocol = "all"
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# Egress stays closed except to Google APIs on the restricted VIP ...
resource "google_compute_firewall" "allow_egress_google_apis" {
  name               = "allow-egress-google-apis"
  network            = google_compute_network.this.id
  direction          = "EGRESS"
  priority           = 1000
  destination_ranges = [local.restricted_vip]
  target_tags        = [var.workload_tag]

  allow {
    protocol = "tcp"
    ports    = ["443"]
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# ... and to private destinations: the VPC itself (which holds the Private
# Service Connect endpoint) and the range reserved for managed services.
resource "google_compute_firewall" "allow_egress_internal" {
  name               = "allow-egress-internal"
  network            = google_compute_network.this.id
  direction          = "EGRESS"
  priority           = 1000
  destination_ranges = [var.internal_range, local.services_range]

  allow {
    protocol = "all"
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# ------------------------------------------------------------------ private access to Google APIs
# Send *.googleapis.com to the restricted VIP, so API calls never use a public address.
resource "google_compute_route" "restricted_apis" {
  name             = "route-restricted-apis"
  network          = google_compute_network.this.id
  dest_range       = local.restricted_vip
  next_hop_gateway = "default-internet-gateway"
  priority         = 1000
}

resource "google_dns_managed_zone" "googleapis" {
  name        = "zone-googleapis"
  dns_name    = "googleapis.com."
  description = "Resolve Google APIs to the restricted VIP"
  visibility  = "private"

  private_visibility_config {
    networks {
      network_url = google_compute_network.this.id
    }
  }
}

resource "google_dns_record_set" "restricted" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "restricted.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

resource "google_dns_record_set" "googleapis_wildcard" {
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "*.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["restricted.googleapis.com."]
}

# One internal Private Service Connect address for the whole Google API bundle.
resource "google_compute_global_address" "psc" {
  name         = "psc-google-apis"
  purpose      = "PRIVATE_SERVICE_CONNECT"
  address_type = "INTERNAL"
  address      = var.psc_address
  network      = google_compute_network.this.id
}

resource "google_compute_global_forwarding_rule" "psc" {
  name                  = "pscgoogleapis" # lowercase letters and digits only, 20 at most
  target                = "all-apis"
  network               = google_compute_network.this.id
  ip_address            = google_compute_global_address.psc.id
  load_balancing_scheme = ""
}

# ------------------------------------------------------------------ private DNS for your own names
resource "google_dns_managed_zone" "internal" {
  count = var.private_zone_dns_name == null ? 0 : 1

  name        = "zone-internal"
  dns_name    = var.private_zone_dns_name
  description = "Internal names"
  visibility  = "private"

  private_visibility_config {
    networks {
      network_url = google_compute_network.this.id
    }
  }
}

# ------------------------------------------------------------------ private managed services
# Cloud SQL, Memorystore and similar are reached over a peered private range.
resource "google_compute_global_address" "services" {
  name          = "google-managed-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  address       = var.services_range_address
  prefix_length = 16
  network       = google_compute_network.this.id
}

resource "google_service_networking_connection" "services" {
  network                 = google_compute_network.this.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.services.name]
}

resource "google_sql_database_instance" "this" {
  count = var.create_database ? 1 : 0

  name                = "sql-${var.name}"
  region              = var.region
  database_version    = "POSTGRES_15"
  deletion_protection = false # a reference build: set this to true for anything you keep

  settings {
    tier = "db-custom-1-3840"

    ip_configuration {
      ipv4_enabled    = false # no public address
      private_network = google_compute_network.this.id
    }
  }

  depends_on = [google_service_networking_connection.services]
}

# ------------------------------------------------------------------ guardrails (optional)
resource "google_org_policy_policy" "no_external_ip" {
  count = var.enforce_org_policies ? 1 : 0

  name   = "projects/${var.project_id}/policies/compute.vmExternalIpAccess"
  parent = "projects/${var.project_id}"

  spec {
    rules {
      deny_all = "TRUE" # a list constraint: deny every value
    }
  }
}

resource "google_org_policy_policy" "enforced" {
  for_each = var.enforce_org_policies ? toset(["sql.restrictPublicIp", "storage.publicAccessPrevention"]) : toset([])

  name   = "projects/${var.project_id}/policies/${each.value}"
  parent = "projects/${var.project_id}"

  spec {
    rules {
      enforce = "TRUE"
    }
  }
}

# ------------------------------------------------------------------ console and APIs (optional)
# The same variable becomes an access level, so the allowlist also governs API
# access. Created only when access_policy_id is set.
data "google_project" "this" {
  project_id = var.project_id
}

resource "google_access_context_manager_access_level" "known_ips" {
  count = var.access_policy_id == null ? 0 : 1

  parent = "accessPolicies/${var.access_policy_id}"
  name   = "accessPolicies/${var.access_policy_id}/accessLevels/known_ips"
  title  = "Known IPs"

  basic {
    conditions {
      ip_subnetworks = var.allowlist
    }
  }
}

# Calls to the restricted services from outside the perimeter are admitted
# only from the known ranges.
resource "google_access_context_manager_service_perimeter" "this" {
  count = var.access_policy_id == null ? 0 : 1

  parent = "accessPolicies/${var.access_policy_id}"
  name   = "accessPolicies/${var.access_policy_id}/servicePerimeters/perimeter_prod"
  title  = "perimeter-prod"

  status {
    resources           = ["projects/${data.google_project.this.number}"]
    restricted_services = var.restricted_services
    access_levels       = [google_access_context_manager_access_level.known_ips[0].name]
  }
}

# Binds the level to the administrators' group: its members can then use the
# console and every Google Cloud API only from the known ranges.
resource "google_access_context_manager_gcp_user_access_binding" "admins" {
  count = var.admin_group_id == null ? 0 : 1

  organization_id = var.organization_id
  group_key       = var.admin_group_id
  access_levels   = [google_access_context_manager_access_level.known_ips[0].name]

  lifecycle {
    precondition {
      condition     = var.access_policy_id != null && var.organization_id != null
      error_message = "Binding the administrators' group needs access_policy_id and organization_id as well."
    }
  }
}
