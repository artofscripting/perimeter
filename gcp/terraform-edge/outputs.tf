output "load_balancer_ip" {
  description = "The one public address. Create a DNS A record for the hostname that points at it."
  value       = google_compute_global_address.app.address
}

output "url" {
  description = "Public address of the app. It answers once the DNS record resolves and the certificate is ACTIVE, which can take up to an hour."
  value       = "https://${var.hostname}"
}

output "certificate_name" {
  description = "Google-managed certificate. Check it with: gcloud compute ssl-certificates describe <name> --global"
  value       = google_compute_managed_ssl_certificate.app.name
}

output "cloud_run_service_name" {
  description = "The private backend."
  value       = google_cloud_run_v2_service.app.name
}

output "cloud_run_uri" {
  description = "The service's run.app address. It must NOT answer from the internet: use it for check 2 of the guide's \"Verify the edge\"."
  value       = google_cloud_run_v2_service.app.uri
}

output "cloud_run_service_account" {
  description = "Identity the app runs as. It starts with no roles: grant it only what the app needs."
  value       = google_service_account.app.email
}

output "backend_service_name" {
  description = "Backend service that carries Cloud CDN, the Cloud Armor policy and, when enabled, Identity-Aware Proxy."
  value       = google_compute_backend_service.app.name
}

output "security_policy_name" {
  description = "The Cloud Armor policy."
  value       = google_compute_security_policy.app.name
}

output "armor_enforcing" {
  description = "False while armor_preview is true: the WAF and rate-limit rules then only log."
  value       = !var.armor_preview
}

output "iap_enabled" {
  description = "Whether visitors must sign in through Identity-Aware Proxy."
  value       = var.enable_iap
}

output "edge_log_sink_name" {
  description = "Project sink routing load balancer, Cloud Run and Cloud NAT logs to the baseline's log bucket."
  value       = google_logging_project_sink.edge.name
}

output "firewall_policy_name" {
  description = "The egress firewall policy, when create_egress is true."
  value       = var.create_egress ? google_compute_network_firewall_policy.edge[0].name : null
}

output "nat_name" {
  description = "The Cloud NAT gateway, when create_egress is true."
  value       = var.create_egress ? google_compute_router_nat.edge[0].name : null
}

# The enforcement order is an argument of the network resource, and the network
# belongs to the baseline module. Two Terraform states must not manage one
# resource, so this module does not touch it. The baseline has a variable for it instead.
output "enforcement_order_instructions" {
  description = "What to set in the baseline module when create_egress is true. Until it is done, the baseline's deny-all-egress rule answers before the firewall policy and the egress allow has no effect."
  value       = var.create_egress ? "The network ${var.network_name} must evaluate firewall policies before its own rules. In the baseline module (../terraform), set firewall_policy_enforcement_order = \"BEFORE_CLASSIC_FIREWALL\" in terraform.tfvars and apply it. Do not rely on 'gcloud compute networks update' alone: the baseline's next apply would set the order back. Set it back to AFTER_CLASSIC_FIREWALL after you turn create_egress off." : null
}
