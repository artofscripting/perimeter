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

run "secure_ubuntu" {
  command = plan

  assert {
    condition     = length(google_compute_instance.ubuntu[0].network_interface[0].access_config) == 0 && google_compute_instance.ubuntu[0].shielded_instance_config[0].enable_secure_boot && google_compute_instance.ubuntu[0].metadata["enable-oslogin"] == "TRUE"
    error_message = "The Ubuntu VM needs no external IP, Shielded VM and OS Login."
  }
  assert {
    condition     = contains(google_compute_instance.ubuntu[0].tags, "perimeter") && contains(google_dns_record_set.agent_repo[0].rrdatas, "199.36.153.8") && contains(google_compute_firewall.allow_egress_agent_repo[0].destination_ranges, "199.36.153.8/30")
    error_message = "The VM must carry the workload tag and reach the agent repository through private.googleapis.com only."
  }
  assert {
    condition     = strcontains(google_compute_instance.ubuntu[0].metadata["user-data"], "google-cloud-ops-agent") && strcontains(google_compute_instance.ubuntu[0].metadata["user-data"], "ufw allow proto tcp from 198.51.100.7/32 to any port 22") && !strcontains(google_compute_instance.ubuntu[0].metadata["user-data"], "\r")
    error_message = "cloud-init must install the Ops Agent and repeat the allowlist in ufw, with LF line endings."
  }
  assert {
    condition     = strcontains(google_logging_project_sink.this.filter, "log_id(\"syslog\")") && strcontains(google_logging_project_sink.this.filter, "log_id(\"ubuntu_security\")") && length(google_project_iam_member.ubuntu) == 2
    error_message = "Ubuntu logs must route to the log bucket, written by a least-privilege service account."
  }
}

run "single_known_network" {
  command = plan
  variables {
    allowlist = ["203.0.113.0/25"]
  }
  assert {
    condition     = length(google_compute_firewall.allow_allowlist.source_ranges) == 1 && !strcontains(google_compute_instance.ubuntu[0].metadata["user-data"], "198.51.100.7/32")
    error_message = "One known network must be enough, and removed entries must leave the host firewall too."
  }
}

run "ubuntu_disabled" {
  command = plan
  variables {
    create_ubuntu = false
  }
  assert {
    condition     = length(google_compute_instance.ubuntu) == 0 && length(google_dns_managed_zone.agent_repo) == 0 && output.ubuntu_instance_name == null
    error_message = "create_ubuntu = false must remove the VM and its private repository path."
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
