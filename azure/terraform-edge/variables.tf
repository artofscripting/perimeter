variable "subscription_id" {
  description = "Subscription to build in. Use the same one as the baseline."
  type        = string
}

variable "location" {
  description = "Azure region to build in. Use the baseline's region."
  type        = string
  default     = "eastus"
}

variable "resource_group_name" {
  description = "The baseline's resource group. The edge is built in it; this module does not create it."
  type        = string
  default     = "rg-perimeter"
}

variable "name" {
  description = "Short name used in resource names."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ from the baseline
# These describe what ../terraform already built. Pass its outputs in rather
# than reading its state, so the two modules stay independent.
variable "app_vnet_id" {
  description = "Resource ID of the baseline VNet (baseline output vnet_id). Its name, used for the peering, is read from the end of the ID."
  type        = string

  validation {
    condition     = can(regex("(?i)/providers/Microsoft\\.Network/virtualNetworks/[^/]+$", var.app_vnet_id))
    error_message = "Give the full resource ID of the baseline VNet, ending in /virtualNetworks/<name>."
  }
}

variable "app_vnet_cidr" {
  description = "Address space of the baseline VNet. It is the only source the firewall lets out."
  type        = string
  default     = "10.0.0.0/16"

  validation {
    condition     = can(cidrhost(var.app_vnet_cidr, 0))
    error_message = "The baseline VNet range needs a valid CIDR."
  }
}

variable "app_subnet_id" {
  description = "Resource ID of the baseline workload subnet, snet-app (baseline output app_subnet_id). The firewall's route table is attached to it."
  type        = string

  validation {
    condition     = can(regex("(?i)/virtualNetworks/[^/]+/subnets/[^/]+$", var.app_subnet_id))
    error_message = "Give the full resource ID of the baseline app subnet, ending in /subnets/<name>."
  }
}

variable "app_nsg_name" {
  description = "Name of the baseline NSG on the app subnet. It gains one rule that admits the gateway on 443."
  type        = string
  default     = "nsg-app"
}

variable "log_analytics_workspace_id" {
  description = "Resource ID of the baseline Log Analytics workspace (baseline output log_analytics_workspace_id). Null skips the edge diagnostic settings."
  type        = string
  default     = null
}

# ------------------------------------------------------------------ hub/edge network
variable "edge_vnet_cidr" {
  description = "Address space of the hub/edge VNet. It must not overlap the baseline VNet."
  type        = string
  default     = "10.1.0.0/16"

  validation {
    condition     = can(cidrhost(var.edge_vnet_cidr, 0))
    error_message = "The edge VNet range needs a valid CIDR."
  }
}

variable "appgw_subnet_cidr" {
  description = "Range of AppGatewaySubnet. The baseline NSG admits exactly this range on 443."
  type        = string
  default     = "10.1.0.0/24"

  validation {
    condition     = can(cidrhost(var.appgw_subnet_cidr, 0))
    error_message = "The gateway subnet range needs a valid CIDR."
  }
}

variable "firewall_subnet_cidr" {
  description = "Range of AzureFirewallSubnet. Azure requires a /26 or larger."
  type        = string
  default     = "10.1.1.0/26"

  validation {
    condition     = can(cidrhost(var.firewall_subnet_cidr, 0)) && try(tonumber(split("/", var.firewall_subnet_cidr)[1]) <= 26, false)
    error_message = "AzureFirewallSubnet needs a valid CIDR of /26 or larger."
  }
}

# ------------------------------------------------------------------ public name
variable "hostname" {
  description = "Public host name of the app. It becomes the Front Door custom domain and the Host header sent to the gateway."
  type        = string
  default     = "app.example.com"
}

# ------------------------------------------------------------------ web gateway (section 2)
variable "create_application_gateway" {
  description = "Create the Application Gateway WAF_v2 from section 2 and use it as the Front Door origin, locked to Front Door as in section 5. Set it to false when origin_private_link_resource_id is set."
  type        = bool
  default     = true
}

variable "backend_address" {
  description = "The private app behind the gateway: its private FQDN or private IP address. Required when create_application_gateway is true."
  type        = string
  default     = null
}

variable "gateway_certificate_key_vault_secret_id" {
  description = "Key Vault secret ID of the TLS certificate for the gateway's HTTPS listener, e.g. https://<vault>.vault.azure.net/secrets/<name>. Leave the version off so renewals are picked up. Required when create_application_gateway is true."
  type        = string
  default     = null

  validation {
    condition     = var.gateway_certificate_key_vault_secret_id == null || can(regex("^https://[^/]+/secrets/[^/]+", var.gateway_certificate_key_vault_secret_id))
    error_message = "Give a Key Vault secret ID such as https://<vault>.vault.azure.net/secrets/<name>."
  }
}

variable "gateway_identity_id" {
  description = "Resource ID of the user-assigned managed identity the gateway uses to read that certificate. Grant it Key Vault Secrets User on the vault first. Required when create_application_gateway is true."
  type        = string
  default     = null
}

variable "gateway_waf_mode" {
  description = "Mode of the gateway's WAF policy. Use Detection while you look for false positives in AGWFirewallLogs, then return to Prevention."
  type        = string
  default     = "Prevention"

  validation {
    condition     = contains(["Prevention", "Detection"], var.gateway_waf_mode)
    error_message = "Use Prevention or Detection."
  }
}

variable "gateway_origin_host_name" {
  description = "Host name Front Door uses to reach the gateway. Null uses the gateway's public IP address. Set a DNS name that points at that address if you prefer one."
  type        = string
  default     = null
}

# ------------------------------------------------------------------ Front Door (section 3)
variable "origin_private_link_resource_id" {
  description = "Resource ID of an App Service that Front Door should reach over Private Link. When set, the app is the origin and no gateway is needed: also set create_application_gateway = false."
  type        = string
  default     = null
}

variable "origin_private_link_host_name" {
  description = "Host name of that App Service, e.g. <app-name>.azurewebsites.net. Required when origin_private_link_resource_id is set."
  type        = string
  default     = null
}

variable "health_probe_path" {
  description = "Path Front Door probes on the origin."
  type        = string
  default     = "/healthz"
}

variable "rate_limit_requests_per_minute" {
  description = "Requests one client may send in a minute before the Front Door WAF blocks it."
  type        = number
  default     = 1000

  validation {
    condition     = var.rate_limit_requests_per_minute >= 10 && floor(var.rate_limit_requests_per_minute) == var.rate_limit_requests_per_minute
    error_message = "The rate limit must be a whole number of at least 10 requests."
  }
}

# ------------------------------------------------------------------ firewall (section 4)
variable "create_firewall" {
  description = "Create Azure Firewall Premium, its policy and the app subnet's route to it, from section 4. Off by default: it is the most expensive part of the edge."
  type        = bool
  default     = false
}

variable "firewall_allowed_fqdns" {
  description = "The only destinations the app may reach over HTTPS. Everything else is denied."
  type        = list(string)
  default     = ["api.stripe.com", "*.blob.core.windows.net"]

  validation {
    condition     = length(var.firewall_allowed_fqdns) > 0 && !contains(var.firewall_allowed_fqdns, "*")
    error_message = "List at least one FQDN, and not a bare *, which would allow every destination."
  }
}
