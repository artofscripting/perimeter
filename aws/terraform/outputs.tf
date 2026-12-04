output "vpc_id" {
  description = "The private VPC."
  value       = aws_vpc.this.id
}

output "vpc_cidr" {
  description = "Range of the VPC. The public-edge module takes it as app_vpc_cidr."
  value       = aws_vpc.this.cidr_block
}

output "app_subnet_id" {
  description = "Subnet for private workloads."
  value       = aws_subnet.app.id
}

output "endpoint_subnet_id" {
  description = "Subnet holding the interface endpoints and the database."
  value       = aws_subnet.endpoints.id
}

output "private_route_table_id" {
  description = "Route table of the private subnets. A peered edge VPC adds its route here."
  value       = aws_route_table.private.id
}

output "allowlist_prefix_list_id" {
  description = "The managed prefix list. Reference this in any new ingress rule, never a raw CIDR."
  value       = aws_ec2_managed_prefix_list.allowlist.id
}

output "workload_security_group_id" {
  description = "Attach this to private workloads."
  value       = aws_security_group.workload.id
}

output "api_policy_arn" {
  description = "The console/API allowlist policy. It is not attached to anything: read the lockout warning in the guide first."
  value       = aws_iam_policy.known_networks_only.arn
}

output "api_policy_json" {
  description = "The same policy as JSON, for use as a service control policy."
  value       = data.aws_iam_policy_document.known_networks_only.json
}

output "database_address" {
  description = "Private address of the database, when create_database is true."
  value       = var.create_database ? aws_db_instance.this[0].address : null
}

output "database_secret_arn" {
  description = "Secrets Manager secret that holds the database password."
  value       = var.create_database ? aws_db_instance.this[0].master_user_secret[0].secret_arn : null
}

output "ubuntu_instance_id" {
  description = "The secure Ubuntu instance. Connect with: aws ssm start-session --target <id>."
  value       = var.create_ubuntu ? aws_instance.ubuntu[0].id : null
}

output "ubuntu_private_ip" {
  description = "Private address of the Ubuntu instance."
  value       = var.create_ubuntu ? aws_instance.ubuntu[0].private_ip : null
}

output "ubuntu_log_group_name" {
  description = "CloudWatch log group holding the Ubuntu instance's auth, syslog, kernel, firewall and update logs."
  value       = local.ship_ubuntu_logs ? aws_cloudwatch_log_group.ubuntu[0].name : null
}

output "flow_log_group_name" {
  description = "CloudWatch log group for accepted and rejected VPC traffic."
  value       = var.enable_logging ? aws_cloudwatch_log_group.flow[0].name : null
}

output "audit_trail_arn" {
  description = "Multi-region CloudTrail trail for management events."
  value       = var.enable_logging ? aws_cloudtrail.this[0].arn : null
}

output "audit_bucket_name" {
  description = "Encrypted, versioned audit archive. Read through the VPC's S3 gateway endpoint."
  value       = var.enable_logging ? aws_s3_bucket.audit[0].id : null
}
