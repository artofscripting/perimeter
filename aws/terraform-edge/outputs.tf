output "public_url" {
  description = "Where users reach the app, once DNS points the hostname at CloudFront."
  value       = "https://${var.hostname}"
}

output "cloudfront_domain_name" {
  description = "Point the hostname at this with an alias (or CNAME) record, unless route53_zone_id did it for you."
  value       = aws_cloudfront_distribution.edge.domain_name
}

output "cloudfront_distribution_id" {
  description = "The CloudFront distribution in front of the load balancer."
  value       = aws_cloudfront_distribution.edge.id
}

output "waf_web_acl_arn" {
  description = "The web ACL attached to CloudFront. It lives in us-east-1."
  value       = aws_wafv2_web_acl.edge.arn
}

output "edge_vpc_id" {
  description = "The edge VPC."
  value       = aws_vpc.edge.id
}

output "public_subnet_ids" {
  description = "The two public subnets that hold the load balancer."
  value       = aws_subnet.public[*].id
}

output "firewall_subnet_id" {
  description = "Subnet reserved for the Network Firewall endpoint."
  value       = aws_subnet.firewall.id
}

output "peering_connection_id" {
  description = "The peering connection between the edge VPC and the baseline VPC."
  value       = aws_vpc_peering_connection.app.id
}

output "alb_dns_name" {
  description = "The load balancer's own name. A request sent here directly must fail: use it for check 2 of \"Verify the edge\"."
  value       = aws_lb.edge.dns_name
}

output "alb_arn" {
  description = "The internet-facing load balancer."
  value       = aws_lb.edge.arn
}

output "alb_security_group_id" {
  description = "The load balancer's security group: the only source the app accepts on its port."
  value       = aws_security_group.alb.id
}

output "target_group_arn" {
  description = "Target group holding the app's private addresses. Check target health here first if the site returns 502 or 503."
  value       = aws_lb_target_group.app.arn
}

output "origin_secret_header" {
  description = "Name of the header CloudFront adds to origin requests."
  value       = local.origin_secret_header
}

output "origin_secret" {
  description = "Value of that header. Read it with: terraform output -raw origin_secret. Anyone who has it can pass the listener rule, so treat it like a password."
  value       = random_password.origin_secret.result
  sensitive   = true
}

output "network_firewall_arn" {
  description = "The Network Firewall, when create_network_firewall is true."
  value       = var.create_network_firewall ? aws_networkfirewall_firewall.edge[0].arn : null
}

output "nat_gateway_id" {
  description = "The NAT gateway behind the firewall, when create_network_firewall is true."
  value       = var.create_network_firewall ? aws_nat_gateway.edge[0].id : null
}

output "nat_public_ip" {
  description = "Address that outbound traffic through the NAT gateway comes from."
  value       = var.create_network_firewall ? aws_eip.nat[0].public_ip : null
}

output "waf_log_group_name" {
  description = "CloudWatch log group for WAF requests, in us-east-1."
  value       = var.enable_logging ? aws_cloudwatch_log_group.waf[0].name : null
}

output "flow_log_group_name" {
  description = "CloudWatch log group for accepted and rejected traffic in the edge VPC."
  value       = var.enable_logging ? aws_cloudwatch_log_group.flow[0].name : null
}

output "alb_log_bucket_name" {
  description = "Bucket holding the load balancer's access logs, under alb/."
  value       = var.enable_logging ? aws_s3_bucket.alb_logs[0].id : null
}

output "firewall_log_group_names" {
  description = "CloudWatch log groups for the firewall's flow and alert logs, when both the firewall and logging are on."
  value       = local.log_firewall ? { for k, g in aws_cloudwatch_log_group.firewall : k => g.name } : null
}
