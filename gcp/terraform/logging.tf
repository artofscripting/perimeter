resource "google_project_service" "logging" {
  project            = var.project_id
  service            = "logging.googleapis.com"
  disable_on_destroy = false
}

resource "google_logging_project_bucket_config" "this" {
  project        = var.project_id
  location       = var.region
  bucket_id      = "${var.name}-logs"
  retention_days = var.log_retention_days

  depends_on = [google_project_service.logging]
}

resource "google_logging_project_sink" "this" {
  project                = var.project_id
  name                   = "${var.name}-logs"
  destination            = "logging.googleapis.com/projects/${var.project_id}/locations/${var.region}/buckets/${google_logging_project_bucket_config.this.bucket_id}"
  unique_writer_identity = true
  filter                 = <<-EOT
    log_id("cloudaudit.googleapis.com/activity") OR
    log_id("cloudaudit.googleapis.com/system_event") OR
    log_id("cloudaudit.googleapis.com/policy") OR
    log_id("cloudaudit.googleapis.com/data_access") OR
    log_id("compute.googleapis.com/vpc_flows") OR
    log_id("compute.googleapis.com/firewall") OR
    log_id("dns.googleapis.com/dns_queries") OR
    log_id("syslog") OR
    log_id("ubuntu_security")
  EOT
}

# This is authoritative for each listed service. Import/reconcile existing
# audit configurations and exemptions before adopting an existing project.
resource "google_project_iam_audit_config" "this" {
  for_each = toset(["compute.googleapis.com", "storage.googleapis.com", "sqladmin.googleapis.com", "secretmanager.googleapis.com"])

  project = var.project_id
  service = each.value

  dynamic "audit_log_config" {
    for_each = toset(["ADMIN_READ", "DATA_READ", "DATA_WRITE"])
    content {
      log_type = audit_log_config.value
    }
  }
}

resource "google_dns_policy" "logging" {
  name           = "${var.name}-dns-logging"
  enable_logging = true

  networks {
    network_url = google_compute_network.this.id
  }
}
