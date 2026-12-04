variable "region" {
  description = "AWS region to build in."
  type        = string
  default     = "us-east-1"
}

variable "name" {
  description = "Prefix for resource names and tags."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ the allowlist
# The known networks: the only sources allowed to reach anything. This is the
# one place the allowlist is defined. It feeds the managed prefix list that
# every ingress rule references, and the policy that gates the console and API.
variable "allowlist" {
  description = "Known networks allowed in. Edit this one variable to change who has access."
  type = list(object({
    cidr        = string
    description = string
  }))
  default = [
    { cidr = "203.0.113.0/24", description = "HQ office" },
    { cidr = "198.51.100.7/32", description = "Corp VPN egress" },
    { cidr = "192.0.2.10/32", description = "On-call admin" },
  ]

  validation {
    condition     = length(var.allowlist) > 0 && alltrue([for e in var.allowlist : can(cidrhost(e.cidr, 0))])
    error_message = "The allowlist cannot be empty, and every entry needs a valid IPv4 CIDR."
  }

  validation {
    condition     = alltrue([for e in var.allowlist : !endswith(e.cidr, "/0")])
    error_message = "A /0 range admits the whole internet, which defeats the allowlist."
  }
}

variable "allowlist_max_entries" {
  description = "Size of the prefix list. Every security-group rule that references the list counts as this many rules toward the group's quota (60 by default), so keep it small."
  type        = number
  default     = 10
}

variable "allowed_ports" {
  description = "TCP ports the allowlist may reach on workloads."
  type        = list(number)
  default     = [22, 3389, 443]
}

# ------------------------------------------------------------------ network
variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.0.0.0/16"
}

variable "app_subnet_cidr" {
  description = "Subnet for private workloads."
  type        = string
  default     = "10.0.1.0/24"
}

variable "endpoint_subnet_cidr" {
  description = "Subnet for interface endpoints and the database. Placed in a second availability zone."
  type        = string
  default     = "10.0.2.0/24"
}

variable "interface_endpoints" {
  description = "AWS services reached privately through interface endpoints. Each one bills by the hour."
  type        = list(string)
  default     = ["ssm", "ssmmessages", "ec2messages", "secretsmanager", "ecr.api", "ecr.dkr", "logs", "sts", "kms", "monitoring"]
}

variable "private_zone_name" {
  description = "Private hosted zone for your own internal names. Set to null to skip it."
  type        = string
  default     = "internal.perimeter"
}

# ------------------------------------------------------------------ optional parts
variable "create_database" {
  description = "Create the private PostgreSQL instance from section 5 of the guide."
  type        = bool
  default     = false
}

variable "create_ubuntu" {
  description = "Create the secure Ubuntu 24.04 instance from section 7b of the guide, with its logs shipped to CloudWatch Logs when enable_logging is true."
  type        = bool
  default     = true
}

variable "ubuntu_instance_type" {
  description = "Instance type of the Ubuntu instance."
  type        = string
  default     = "t3.micro"
}

variable "break_glass_role_name" {
  description = "Role exempted from the console/API allowlist policy. Create it before you attach the policy."
  type        = string
  default     = "perimeter-break-glass"
}

variable "enable_logging" {
  description = "Enable VPC Flow Logs and an account-wide, multi-region CloudTrail management-event trail."
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "CloudWatch retention and S3 current/noncurrent version expiration. Noncurrent versions have an additional retention period."
  type        = number
  default     = 30

  validation {
    condition     = contains([30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "Use a supported CloudWatch retention period of at least 30 days."
  }
}
