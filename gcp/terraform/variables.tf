variable "project_id" {
  description = "Project to build in."
  type        = string
}

variable "region" {
  description = "Region to build in."
  type        = string
  default     = "us-central1"
}

variable "name" {
  description = "Short name used in resource names."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ the allowlist
# The known networks: the only sources allowed to reach anything. This is the
# one place the allowlist is defined. It feeds the ingress firewall rule and,
# when an access policy is given, the access level that gates the APIs.
variable "allowlist" {
  description = "Known networks allowed in. Edit this one variable to change who has access."
  type        = list(string)
  default     = ["203.0.113.0/24", "198.51.100.7/32", "192.0.2.10/32"]

  validation {
    condition     = length(var.allowlist) > 0 && alltrue([for c in var.allowlist : can(cidrhost(c, 0))])
    error_message = "The allowlist cannot be empty, and every entry needs a valid CIDR."
  }

  validation {
    condition     = alltrue([for c in var.allowlist : !endswith(c, "/0")])
    error_message = "A /0 range admits the whole internet, which defeats the allowlist."
  }
}

variable "allowed_ports" {
  description = "TCP ports the allowlist may reach on workloads."
  type        = list(string)
  default     = ["22", "3389", "443"]
}

variable "workload_tag" {
  description = "Network tag that marks a VM as a private workload. The allowlist rule applies to instances that carry it."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ network
variable "internal_range" {
  description = "Private range the VPC uses. Holds the subnet and the Private Service Connect address."
  type        = string
  default     = "10.0.0.0/16"
}

variable "subnet_cidr" {
  description = "Subnet for private workloads."
  type        = string
  default     = "10.0.1.0/24"
}

variable "psc_address" {
  description = "Internal address of the Private Service Connect endpoint for Google APIs. Must sit outside every subnet range."
  type        = string
  default     = "10.0.0.100"
}

variable "firewall_policy_enforcement_order" {
  description = "When a network firewall policy is evaluated: AFTER_CLASSIC_FIREWALL (the default) reads this module's firewall rules first. Set BEFORE_CLASSIC_FIREWALL when the public-edge module's egress policy is in use, or the deny-all-egress rule here answers before that policy can allow anything."
  type        = string
  default     = "AFTER_CLASSIC_FIREWALL"

  validation {
    condition     = contains(["AFTER_CLASSIC_FIREWALL", "BEFORE_CLASSIC_FIREWALL"], var.firewall_policy_enforcement_order)
    error_message = "Use AFTER_CLASSIC_FIREWALL or BEFORE_CLASSIC_FIREWALL."
  }
}

variable "services_range_address" {
  description = "First address of the /16 reserved for Google-managed services such as Cloud SQL."
  type        = string
  default     = "10.10.0.0"
}

variable "private_zone_dns_name" {
  description = "Private DNS zone for your own internal names, with the trailing dot. Set to null to skip it."
  type        = string
  default     = "internal.perimeter."
}

# ------------------------------------------------------------------ optional parts
variable "create_database" {
  description = "Create the private Cloud SQL instance from section 3c of the guide."
  type        = bool
  default     = false
}

variable "create_ubuntu" {
  description = "Create the secure Ubuntu 24.04 VM from section 6b of the guide, with the Ops Agent shipping its logs to the log bucket."
  type        = bool
  default     = true
}

variable "ubuntu_machine_type" {
  description = "Machine type of the Ubuntu VM."
  type        = string
  default     = "e2-small"
}

variable "ubuntu_zone" {
  description = "Zone of the Ubuntu VM. Defaults to the region's \"-a\" zone."
  type        = string
  default     = null
}

variable "enforce_org_policies" {
  description = "Set the project-level organization policies from section 6 (no external IPs, no public Cloud SQL, no public buckets). Needs the Organization Policy Administrator role."
  type        = bool
  default     = false
}

# ------------------------------------------------------------------ console and APIs
variable "access_policy_id" {
  description = "Numeric ID of the organization's Access Context Manager policy. When set, the module creates the access level and the VPC Service Controls perimeter from section 4. Run Terraform from an allowlisted address, or the perimeter will refuse your own next apply."
  type        = string
  default     = null
}

variable "restricted_services" {
  description = "Services the perimeter guards."
  type        = list(string)
  default     = ["storage.googleapis.com", "sqladmin.googleapis.com", "secretmanager.googleapis.com", "logging.googleapis.com"]
}

variable "organization_id" {
  description = "Numeric organization ID. Needed only with admin_group_id."
  type        = string
  default     = null
}

variable "admin_group_id" {
  description = "ID of the administrators' group to bind to the access level, which gates the console and every API for its members. Leave null until you have another administrators' group with no binding as the way back in."
  type        = string
  default     = null
}

variable "log_retention_days" {
  description = "Retention of the dedicated regional log bucket. Built-in _Required and _Default buckets retain their own settings."
  type        = number
  default     = 30

  validation {
    condition     = var.log_retention_days >= 1 && var.log_retention_days <= 3650 && floor(var.log_retention_days) == var.log_retention_days
    error_message = "Log retention must be a whole number from 1 to 3650 days."
  }
}

variable "flow_log_sampling" {
  description = "Secondary VPC Flow Logs sampling rate. Firewall decision logs are enabled separately."
  type        = number
  default     = 0.5

  validation {
    condition     = var.flow_log_sampling > 0 && var.flow_log_sampling <= 1
    error_message = "Flow-log sampling must be greater than zero and at most one."
  }
}
