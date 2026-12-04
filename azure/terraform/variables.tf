variable "subscription_id" {
  description = "Subscription to build in."
  type        = string
}

variable "location" {
  description = "Azure region to build in."
  type        = string
  default     = "eastus"
}

variable "resource_group_name" {
  description = "Resource group that holds everything."
  type        = string
  default     = "rg-perimeter"
}

variable "name" {
  description = "Short name used in resource names."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ the allowlist
# The known networks: the only sources allowed to reach anything. This is the
# one place the allowlist is defined. It feeds the IP Group, the NSG rule and,
# when enabled, the Conditional Access named location.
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

# ------------------------------------------------------------------ network
variable "vnet_cidr" {
  description = "Address space of the VNet."
  type        = string
  default     = "10.0.0.0/16"
}

variable "app_subnet_cidr" {
  description = "Subnet for private workloads."
  type        = string
  default     = "10.0.1.0/24"
}

variable "pe_subnet_cidr" {
  description = "Subnet for private endpoints."
  type        = string
  default     = "10.0.2.0/24"
}

# ------------------------------------------------------------------ optional parts
variable "create_storage" {
  description = "Create the private storage account from section 5 of the guide."
  type        = bool
  default     = true
}

variable "create_sql" {
  description = "Create the private Azure SQL server from section 5 of the guide."
  type        = bool
  default     = false
}

variable "sql_admin_login" {
  description = "Administrator login for the SQL server."
  type        = string
  default     = "sqladmin"
}

variable "assign_policies" {
  description = "Assign the Azure Policy guardrail that denies public IPs on network interfaces."
  type        = bool
  default     = true
}

# ------------------------------------------------------------------ portal and API
variable "create_conditional_access" {
  description = "Create the Conditional Access named location and block policy. Needs Microsoft Entra ID P1 and a Conditional Access Administrator."
  type        = bool
  default     = false
}

variable "emergency_access_group_id" {
  description = "Object ID of the group that holds your emergency-access accounts. It is excluded from the block policy and is required when create_conditional_access is true."
  type        = string
  default     = null
}

variable "conditional_access_state" {
  description = "State of the block policy. It starts in report-only mode: read the sign-in logs before you change this to enabled."
  type        = string
  default     = "enabledForReportingButNotEnforced"

  validation {
    condition     = contains(["enabled", "disabled", "enabledForReportingButNotEnforced"], var.conditional_access_state)
    error_message = "Use enabled, disabled or enabledForReportingButNotEnforced."
  }
}

variable "create_ubuntu" {
  description = "Create the secure Ubuntu 24.04 VM from section 6b of the guide, with the Azure Monitor Agent shipping its syslog to the workspace when enable_logging is true."
  type        = bool
  default     = true
}

variable "ubuntu_vm_size" {
  description = "Size of the Ubuntu VM. It must support Trusted Launch."
  type        = string
  default     = "Standard_B2s"
}

variable "ubuntu_admin_username" {
  description = "Admin user on the Ubuntu VM. It signs in with the SSH key only."
  type        = string
  default     = "perimeteradmin"
}

variable "ubuntu_admin_ssh_public_key" {
  description = "SSH public key for the admin user, e.g. the contents of ~/.ssh/id_ed25519.pub. Required when create_ubuntu is true."
  type        = string
  default     = null
}

variable "enable_logging" {
  description = "Enable private Log Analytics, subscription Activity Log export, blob access logs and VNet flow logs."
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "Log Analytics and VNet flow-log retention in days."
  type        = number
  default     = 30

  validation {
    condition     = var.log_retention_days >= 30 && var.log_retention_days <= 730 && floor(var.log_retention_days) == var.log_retention_days
    error_message = "Log retention must be a whole number from 30 to 730 days."
  }
}

variable "network_watcher_name" {
  description = "Existing regional Network Watcher. Null uses NetworkWatcher_<location>; enable Network Watcher before applying."
  type        = string
  default     = null
}

variable "network_watcher_resource_group_name" {
  description = "Resource group of the existing regional Network Watcher."
  type        = string
  default     = "NetworkWatcherRG"
}
