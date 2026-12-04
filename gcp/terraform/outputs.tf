output "network_id" {
  description = "The private VPC."
  value       = google_compute_network.this.id
}

output "network_name" {
  description = "Name of the VPC, as other resources and gcloud expect it."
  value       = google_compute_network.this.name
}

output "subnet_id" {
  description = "Subnet for private workloads."
  value       = google_compute_subnetwork.app.id
}

output "subnet_name" {
  description = "Name of the subnet for private workloads. The public-edge module takes it as subnet_name."
  value       = google_compute_subnetwork.app.name
}

output "subnet_cidr" {
  description = "Range of that subnet. The public-edge module takes it as subnet_cidr."
  value       = google_compute_subnetwork.app.ip_cidr_range
}

output "workload_tag" {
  description = "Put this network tag on a VM so the allowlist rule applies to it."
  value       = var.workload_tag
}

output "psc_endpoint_address" {
  description = "Internal address of the Private Service Connect endpoint for Google APIs."
  value       = google_compute_global_address.psc.address
}

output "database_private_ip" {
  description = "Private address of the Cloud SQL instance, when create_database is true."
  value       = var.create_database ? google_sql_database_instance.this[0].private_ip_address : null
}

output "access_level_name" {
  description = "Full name of the access level, when access_policy_id is set."
  value       = var.access_policy_id == null ? null : google_access_context_manager_access_level.known_ips[0].name
}

output "ubuntu_instance_name" {
  description = "The secure Ubuntu VM. Connect with: gcloud compute ssh <name> --zone <zone> --internal-ip (OS Login)."
  value       = var.create_ubuntu ? google_compute_instance.ubuntu[0].name : null
}

output "ubuntu_zone" {
  description = "Zone of the Ubuntu VM."
  value       = var.create_ubuntu ? local.ubuntu_zone : null
}

output "ubuntu_private_ip" {
  description = "Private address of the Ubuntu VM."
  value       = var.create_ubuntu ? google_compute_instance.ubuntu[0].network_interface[0].network_ip : null
}

output "log_bucket_id" {
  description = "Regional Cloud Logging bucket holding audit, VPC flow, firewall, DNS query and Ubuntu VM logs."
  value       = google_logging_project_bucket_config.this.id
}

output "log_bucket_name" {
  description = "Short name of that bucket. The public-edge module takes it as log_bucket_name."
  value       = google_logging_project_bucket_config.this.bucket_id
}

output "log_sink_name" {
  description = "Project sink routing perimeter logs to the regional bucket."
  value       = google_logging_project_sink.this.name
}
