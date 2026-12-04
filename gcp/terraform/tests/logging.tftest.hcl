mock_provider "google" {}

variables {
  project_id = "perimeter-prod"
}

run "logging_defaults" {
  command = plan

  assert {
    condition     = google_compute_subnetwork.app.log_config[0].flow_sampling == 0.5 && google_compute_subnetwork.app.log_config[0].aggregation_interval == "INTERVAL_5_SEC"
    error_message = "VPC Flow Logs must use the documented sampling and aggregation."
  }
  assert {
    condition = alltrue([for rule in [
      google_compute_firewall.deny_all_ingress, google_compute_firewall.deny_all_egress,
      google_compute_firewall.allow_allowlist, google_compute_firewall.allow_internal,
      google_compute_firewall.allow_egress_google_apis, google_compute_firewall.allow_egress_internal
    ] : rule.log_config[0].metadata == "INCLUDE_ALL_METADATA"])
    error_message = "All explicit allow and deny firewall rules must be logged."
  }
  assert {
    condition     = google_logging_project_bucket_config.this.retention_days == 30 && google_dns_policy.logging.enable_logging
    error_message = "The regional log bucket needs retention and DNS query logging."
  }
  assert {
    condition     = length(google_project_iam_audit_config.this) == 4 && length(google_project_iam_audit_config.this["storage.googleapis.com"].audit_log_config) == 3 && endswith(google_logging_project_sink.this.destination, "/buckets/perimeter-logs")
    error_message = "Audit sources must include Data Access and route to the same-project log bucket."
  }
  assert {
    condition     = contains(var.restricted_services, "logging.googleapis.com")
    error_message = "The default service perimeter must include Cloud Logging."
  }
}

run "invalid_sampling" {
  command = plan
  variables {
    flow_log_sampling = 0
  }
  expect_failures = [var.flow_log_sampling]
}

run "invalid_retention" {
  command = plan
  variables {
    log_retention_days = 0
  }
  expect_failures = [var.log_retention_days]
}
