variable "project_id" {
  description = "Project to build in. The same project as the baseline."
  type        = string
  default     = "perimeter-prod"
}

variable "region" {
  description = "Region to build in. The same region as the baseline."
  type        = string
  default     = "us-central1"
}

variable "name" {
  description = "Short name used in resource names. Keep it equal to the baseline's."
  type        = string
  default     = "perimeter"
}

# ------------------------------------------------------------------ from the baseline
# The baseline module (../terraform) owns the network, the subnet and the log
# bucket. This module only refers to them by name, so the two states stay
# separate. The defaults are the baseline's defaults.
variable "network_name" {
  description = "Name of the baseline VPC. The baseline's network_name output."
  type        = string
  default     = "net-perimeter"
}

variable "subnet_name" {
  description = "Name of the baseline subnet that Cloud Run sends its traffic from."
  type        = string
  default     = "snet-app"
}

variable "subnet_cidr" {
  description = "Range of that subnet. The baseline's subnet_cidr variable. The egress firewall rule is limited to it."
  type        = string
  default     = "10.0.1.0/24"

  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0)) && !endswith(var.subnet_cidr, "/0")
    error_message = "The subnet range needs a valid CIDR, and a /0 would aim the egress rule at every source."
  }
}

variable "workload_tag" {
  description = "Network tag that puts Cloud Run under the baseline's firewall rules. The baseline's workload_tag output."
  type        = string
  default     = "perimeter"
}

variable "log_bucket_name" {
  description = "Name of the baseline's regional log bucket: the last part of its log_bucket_id output."
  type        = string
  default     = "perimeter-logs"
}

# ------------------------------------------------------------------ the app
variable "hostname" {
  description = "Public hostname of the app. The Google-managed certificate is issued for it once its DNS record points at the load balancer."
  type        = string
  default     = "app.example.com"

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.hostname))
    error_message = "Give a plain lowercase hostname such as app.example.com: no scheme, no path, no wildcard and no trailing dot."
  }
}

variable "image" {
  description = "Container image Cloud Run serves. The default is Google's public sample, so the module can be tried before your own image exists."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

# ------------------------------------------------------------------ the WAF
variable "armor_preview" {
  description = "Run the Cloud Armor rules in preview: they log what they would block but block nothing. Use true to study the logs first, then set it back to false to enforce."
  type        = bool
  default     = false
}

variable "rate_limit_count" {
  description = "Requests one client address may make in each rate_limit_interval_sec before it gets 429."
  type        = number
  default     = 100

  validation {
    condition     = var.rate_limit_count >= 1 && floor(var.rate_limit_count) == var.rate_limit_count
    error_message = "The rate limit must be a whole number of requests, 1 or more."
  }
}

variable "rate_limit_interval_sec" {
  description = "Length of the rate-limit window, in seconds."
  type        = number
  default     = 60

  validation {
    condition     = contains([10, 30, 60, 120, 180, 240, 300, 600, 900, 1200, 1800, 2700, 3600], var.rate_limit_interval_sec)
    error_message = "Cloud Armor accepts only these windows: 10, 30, 60, 120, 180, 240, 300, 600, 900, 1200, 1800, 2700 or 3600 seconds."
  }
}

# ------------------------------------------------------------------ optional parts
variable "create_egress" {
  description = "Create the egress path from section 4 of the guide: a firewall policy that allows the listed hostnames, and a Cloud NAT gateway for the app subnet. Off by default because hostname rules need the chargeable Cloud NGFW Standard tier and the NAT gateway opens a way out to the internet. Read the enforcement_order_instructions output after turning it on."
  type        = bool
  default     = false
}

variable "egress_allowed_fqdns" {
  description = "Hostnames the app may call on tcp:443 when create_egress is true, for example [\"api.stripe.com\"]. Everything else stays denied by the baseline."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for f in var.egress_allowed_fqdns : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", f))])
    error_message = "Each entry must be a full lowercase hostname such as api.stripe.com: no scheme, no path and no wildcard."
  }
}

variable "enable_iap" {
  description = "Put Identity-Aware Proxy in front of the app, so every visitor signs in first. This also turns Cloud Run's invoker IAM check back on and turns Cloud CDN off, because the two cannot share a backend service."
  type        = bool
  default     = false
}

variable "iap_members" {
  description = "Who may pass Identity-Aware Proxy when enable_iap is true, as IAM members: for example [\"user:alice@example.com\", \"group:staff@example.com\"]."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.iap_members : can(regex("^(user|group|domain|serviceAccount|principal|principalSet):.+", m))])
    error_message = "Each entry needs an IAM member prefix such as user: or group:. allUsers and allAuthenticatedUsers are refused: they would admit anyone."
  }
}

# ------------------------------------------------------------------ logging
variable "lb_log_sample_rate" {
  description = "Share of load balancer requests that are logged. Cloud Armor decisions are part of these logs, so 1.0 keeps every one."
  type        = number
  default     = 1.0

  validation {
    condition     = var.lb_log_sample_rate > 0 && var.lb_log_sample_rate <= 1
    error_message = "The sample rate must be greater than zero and at most one."
  }
}
