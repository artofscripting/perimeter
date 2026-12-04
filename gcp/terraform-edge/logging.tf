# Edge logging ("Enable edge logging" in ../public-edge.md). The baseline's
# sink keeps network and audit logs only. This second sink adds the load
# balancer's request logs (with the Cloud Armor decisions), the app's own
# request and container logs, and Cloud NAT's connection logs, in the same
# regional bucket and so under the same retention.
#
# The sources are switched on where they are defined: log_config on the
# backend service (main.tf), enable_logging on the firewall policy rule and
# log_config on the NAT gateway (firewall.tf). Firewall policy logs already
# match the baseline sink's compute.googleapis.com/firewall filter.

resource "google_logging_project_sink" "edge" {
  project                = var.project_id
  name                   = "${var.name}-edge-logs"
  destination            = "logging.googleapis.com/projects/${var.project_id}/locations/${var.region}/buckets/${var.log_bucket_name}"
  unique_writer_identity = true
  filter                 = <<-EOT
    resource.type="http_load_balancer" OR
    (resource.type="cloud_run_revision" AND resource.labels.service_name="${google_cloud_run_v2_service.app.name}") OR
    log_id("compute.googleapis.com/nat_flows")
  EOT
}
