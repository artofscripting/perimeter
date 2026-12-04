variable "region" {
  description = "AWS region to build the edge VPC and load balancer in. Use the same region as the baseline."
  type        = string
  default     = "us-east-1"
}

variable "name" {
  description = "Prefix for resource names and tags."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ from the baseline
# These describe the private VPC built by ../terraform. They are plain inputs,
# not a remote-state lookup, so the two modules keep separate state and the
# edge can be destroyed without touching the baseline.
variable "app_vpc_id" {
  description = "The baseline (private) VPC. Baseline output: vpc_id."
  type        = string

  validation {
    condition     = startswith(var.app_vpc_id, "vpc-")
    error_message = "app_vpc_id must be a VPC ID such as vpc-0123456789abcdef0."
  }
}

variable "app_vpc_cidr" {
  description = "CIDR block of the baseline VPC. Baseline variable: vpc_cidr."
  type        = string
  default     = "10.0.0.0/16"

  validation {
    condition     = can(cidrhost(var.app_vpc_cidr, 0))
    error_message = "app_vpc_cidr must be a valid IPv4 CIDR."
  }
}

variable "app_route_table_ids" {
  description = "Route tables of the baseline's private subnets. Each gets a route back to the edge VPC. Baseline output: private_route_table_id."
  type        = list(string)

  validation {
    condition     = length(var.app_route_table_ids) > 0 && alltrue([for id in var.app_route_table_ids : startswith(id, "rtb-")])
    error_message = "Give at least one route table ID such as rtb-0123456789abcdef0. Without the return route the app cannot answer the load balancer."
  }
}

variable "app_security_group_id" {
  description = "Security group of the app in the baseline VPC. It gets one rule: the app port from the load balancer's security group. Baseline output: workload_security_group_id."
  type        = string

  validation {
    condition     = startswith(var.app_security_group_id, "sg-")
    error_message = "app_security_group_id must be a security group ID such as sg-0123456789abcdef0."
  }
}

variable "app_private_ips" {
  description = "Private addresses of the app in the baseline VPC. They become the load balancer's targets."
  type        = list(string)
  default     = ["10.0.1.10"]

  validation {
    condition     = length(var.app_private_ips) > 0 && alltrue([for ip in var.app_private_ips : can(cidrhost("${ip}/32", 0))])
    error_message = "Give at least one IPv4 address, without a prefix length."
  }
}

variable "app_port" {
  description = "TCP port the app serves HTTPS on."
  type        = number
  default     = 443
}

variable "health_check_path" {
  description = "Path the load balancer requests to decide whether a target is healthy."
  type        = string
  default     = "/healthz"
}

# ------------------------------------------------------------------ public name and certificates
variable "hostname" {
  description = "Public hostname of the app. Both certificates must cover it."
  type        = string
  default     = "app.example.com"
}

variable "alb_certificate_arn" {
  description = "ACM certificate for the hostname, in the same region as the load balancer."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/", var.alb_certificate_arn))
    error_message = "alb_certificate_arn must be the ARN of an ACM certificate."
  }
}

variable "cloudfront_certificate_arn" {
  description = "ACM certificate for the hostname, in us-east-1. CloudFront reads certificates from that region only."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:acm:us-east-1:[0-9]{12}:certificate/", var.cloudfront_certificate_arn))
    error_message = "cloudfront_certificate_arn must be an ACM certificate in us-east-1, whatever region the app runs in."
  }
}

variable "route53_zone_id" {
  description = "Public hosted zone that holds the hostname. When set, alias records point the hostname at CloudFront. Leave null to create the record yourself."
  type        = string
  default     = null
}

# ------------------------------------------------------------------ edge network
variable "edge_vpc_cidr" {
  description = "CIDR block of the edge VPC. It must not overlap the baseline VPC."
  type        = string
  default     = "10.1.0.0/16"

  validation {
    condition     = can(cidrhost(var.edge_vpc_cidr, 0))
    error_message = "edge_vpc_cidr must be a valid IPv4 CIDR."
  }
}

variable "public_subnet_cidrs" {
  description = "The two public subnets that hold the load balancer, one per availability zone."
  type        = list(string)
  default     = ["10.1.0.0/24", "10.1.1.0/24"]

  validation {
    condition     = length(var.public_subnet_cidrs) == 2 && alltrue([for c in var.public_subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "Give exactly two valid IPv4 CIDRs: an Application Load Balancer needs two availability zones."
  }
}

variable "firewall_subnet_cidr" {
  description = "Subnet reserved for the Network Firewall endpoint."
  type        = string
  default     = "10.1.2.0/24"

  validation {
    condition     = can(cidrhost(var.firewall_subnet_cidr, 0))
    error_message = "firewall_subnet_cidr must be a valid IPv4 CIDR."
  }
}

# ------------------------------------------------------------------ WAF
variable "waf_mode" {
  description = "What the WAF rules do with a match: \"count\" only records it, \"block\" rejects the request. Start with count, read the logs for false positives, then switch to block."
  type        = string
  default     = "count"

  validation {
    condition     = contains(["count", "block"], var.waf_mode)
    error_message = "waf_mode must be \"count\" or \"block\"."
  }
}

variable "waf_rate_limit" {
  description = "Requests one IP address may send in five minutes before the rate rule matches."
  type        = number
  default     = 2000

  validation {
    condition     = var.waf_rate_limit >= 10 && var.waf_rate_limit <= 2000000000
    error_message = "AWS WAF accepts a rate limit between 10 and 2,000,000,000."
  }
}

# ------------------------------------------------------------------ optional parts
variable "create_network_firewall" {
  description = "Create AWS Network Firewall, its NAT gateway and the inspection routing from section 5 of the guide. Off by default: the firewall endpoint is the expensive piece, about $288 a month before traffic."
  type        = bool
  default     = false
}

variable "egress_allowed_domains" {
  description = "Domains the firewall lets outbound HTTP and TLS connections reach. A leading dot matches every subdomain. Used only when create_network_firewall is true."
  type        = list(string)
  default     = ["api.stripe.com", ".amazonaws.com"]
}

variable "enable_logging" {
  description = "Enable the edge logs: WAF, edge VPC flow log, load balancer access logs and, when the firewall exists, its flow and alert logs."
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "CloudWatch retention and S3 expiration for the edge logs."
  type        = number
  default     = 30

  validation {
    condition     = contains([30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "Use a supported CloudWatch retention period of at least 30 days."
  }
}
