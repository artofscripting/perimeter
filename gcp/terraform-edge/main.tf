# Google Cloud public edge: a load balancer, a WAF and an egress firewall in
# front of the private baseline. Mirrors sections 1 and 2 of ../public-edge.md
# here; section 3 is in armor.tf, section 4 in firewall.tf, authentication in
# iap.tf and edge logging in logging.tf.
#
# Apply the baseline module (../terraform) first. It owns the network, the
# subnet and the log bucket, and this module refers to them by name.

locals {
  network_id = "projects/${var.project_id}/global/networks/${var.network_name}"
  subnet_id  = "projects/${var.project_id}/regions/${var.region}/subnetworks/${var.subnet_name}"
}

resource "google_project_service" "run" {
  project            = var.project_id
  service            = "run.googleapis.com"
  disable_on_destroy = false
}

# ------------------------------------------------------------------ §1 private backend
# Its own identity with no roles, so the app does not run as the Compute Engine
# default service account. Grant it only what the app needs, such as
# roles/secretmanager.secretAccessor on one secret.
resource "google_service_account" "app" {
  account_id   = "sa-${var.name}-app"
  display_name = "Cloud Run service ${var.name}-app"
}

resource "google_cloud_run_v2_service" "app" {
  name     = "${var.name}-app"
  location = var.region

  # Which network path is accepted: only the load balancer and the VPC. The
  # run.app URL does not answer the internet.
  ingress = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"

  # Whether each request must carry a Google identity. The load balancer does
  # not sign visitors in, so a public app needs the check off; the ingress
  # setting above still keeps the service off the open internet. With
  # Identity-Aware Proxy in front the check stays on (see iap.tf).
  invoker_iam_disabled = !var.enable_iap

  deletion_protection = false # a reference build: set this to true for anything you keep

  template {
    service_account = google_service_account.app.email

    containers {
      image = var.image
    }

    # Direct VPC egress: everything the app sends leaves through the baseline
    # subnet, so the firewall rules (and Cloud NAT, if built) apply to it. The
    # tag puts it under the baseline rule that allows egress to Google APIs.
    vpc_access {
      egress = "ALL_TRAFFIC"

      network_interfaces {
        network    = var.network_name
        subnetwork = var.subnet_name
        tags       = [var.workload_tag]
      }
    }
  }

  depends_on = [google_project_service.run]
}

# ------------------------------------------------------------------ §2 web gateway
# A serverless network endpoint group is how the load balancer points at a
# Cloud Run service.
resource "google_compute_region_network_endpoint_group" "app" {
  name                  = "neg-app"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.app.name
  }
}

resource "google_compute_backend_service" "app" {
  name                  = "bes-app"
  load_balancing_scheme = "EXTERNAL_MANAGED"

  # Cloud CDN and Identity-Aware Proxy cannot be enabled on the same backend
  # service, so the cache is on for a public app and off behind a login.
  enable_cdn = !var.enable_iap

  # §3: the WAF applies to every request this backend service receives.
  security_policy = google_compute_security_policy.app.id

  backend {
    group = google_compute_region_network_endpoint_group.app.id
  }

  # Request logs, which also carry the Cloud Armor decision for each request.
  log_config {
    enable      = true
    sample_rate = var.lb_log_sample_rate
  }

  # Written out in both states, so that setting enable_iap back to false
  # really switches the login off.
  iap {
    enabled = var.enable_iap
  }
}

# Issued only after the hostname's DNS record points at the address below,
# which can take up to an hour.
resource "google_compute_managed_ssl_certificate" "app" {
  name = "cert-app"

  managed {
    domains = [var.hostname]
  }
}

resource "google_compute_url_map" "app" {
  name            = "um-app"
  default_service = google_compute_backend_service.app.id
}

# Refuse TLS 1.0 and 1.1, and offer modern ciphers only.
resource "google_compute_ssl_policy" "app" {
  name            = "tls-app"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_target_https_proxy" "app" {
  name             = "hp-app"
  url_map          = google_compute_url_map.app.id
  ssl_certificates = [google_compute_managed_ssl_certificate.app.id]
  ssl_policy       = google_compute_ssl_policy.app.id
}

# The one public address. Point the hostname's DNS A record at it.
resource "google_compute_global_address" "app" {
  name = "ip-app"
}

resource "google_compute_global_forwarding_rule" "app" {
  name                  = "fr-app"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  target                = google_compute_target_https_proxy.app.id
  port_range            = "443"
  ip_address            = google_compute_global_address.app.id
}

# Port 80 has no backend at all: its URL map answers every request with a
# redirect to HTTPS, so nothing is ever served in the clear.
resource "google_compute_url_map" "redirect" {
  name = "um-app-redirect"

  default_url_redirect {
    https_redirect         = true
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
    strip_query            = false
  }
}

resource "google_compute_target_http_proxy" "redirect" {
  name    = "hp-app-redirect"
  url_map = google_compute_url_map.redirect.id
}

resource "google_compute_global_forwarding_rule" "redirect" {
  name                  = "fr-app-redirect"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  target                = google_compute_target_http_proxy.redirect.id
  port_range            = "80"
  ip_address            = google_compute_global_address.app.id
}
