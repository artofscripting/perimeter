# ------------------------------------------------------------------ §3 Front Door Premium
# The global entry point: TLS, caching and a WAF in front of every request.
# Premium is required for the managed WAF rule sets and for Private Link origins.
resource "azurerm_cdn_frontdoor_profile" "this" {
  name                = "afd-${var.name}"
  resource_group_name = var.resource_group_name
  sku_name            = "Premium_AzureFrontDoor"
}

# The WAF policy: Microsoft's default rule set, bot protection and a rate limit.
resource "azurerm_cdn_frontdoor_firewall_policy" "this" {
  name                = "wafAfd" # letters and digits only
  resource_group_name = var.resource_group_name
  sku_name            = "Premium_AzureFrontDoor"
  enabled             = true
  mode                = "Prevention"

  managed_rule {
    type    = "Microsoft_DefaultRuleSet"
    version = "2.1"
    action  = "Block"
  }

  managed_rule {
    type    = "Microsoft_BotManagerRuleSet"
    version = "1.0"
    action  = "Block"
  }

  # Block a client that sends more than the threshold in one minute. A rate
  # limit rule needs a match condition; this one matches every request.
  custom_rule {
    name                           = "RateLimit"
    enabled                        = true
    type                           = "RateLimitRule"
    priority                       = 100
    action                         = "Block"
    rate_limit_duration_in_minutes = 1
    rate_limit_threshold           = var.rate_limit_requests_per_minute

    match_condition {
      match_variable = "RequestUri"
      operator       = "Contains"
      match_values   = ["/"]
    }
  }
}

resource "azurerm_cdn_frontdoor_endpoint" "this" {
  name                     = "app"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this.id
}

resource "azurerm_cdn_frontdoor_origin_group" "this" {
  name                     = "og"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this.id

  health_probe {
    protocol            = "Https"
    path                = var.health_probe_path
    request_type        = "HEAD"
    interval_in_seconds = 100
  }

  load_balancing {}
}

# The one origin. Either the App Service over Private Link, so the app needs no
# public endpoint at all, or the Application Gateway's public address, which
# section 5 locks to this Front Door profile.
resource "azurerm_cdn_frontdoor_origin" "this" {
  name                          = "app"
  cdn_frontdoor_origin_group_id = azurerm_cdn_frontdoor_origin_group.this.id
  enabled                       = true

  host_name = local.origin_is_private_link ? var.origin_private_link_host_name : (
    var.gateway_origin_host_name != null ? var.gateway_origin_host_name : one(azurerm_public_ip.agw[*].ip_address)
  )

  # With Private Link the app expects its own name. The gateway expects the
  # public host name, the one its certificate is issued for.
  origin_host_header             = local.origin_is_private_link ? var.origin_private_link_host_name : var.hostname
  https_port                     = 443
  priority                       = 1
  weight                         = 1
  certificate_name_check_enabled = true

  # Front Door asks the app for a private endpoint connection. Approve it on
  # the app (Networking, Private endpoint connections): until then the origin
  # stays unreachable.
  dynamic "private_link" {
    for_each = local.origin_is_private_link ? [1] : []

    content {
      request_message        = "Front Door origin"
      target_type            = "sites"
      location               = var.location
      private_link_target_id = var.origin_private_link_resource_id
    }
  }

  lifecycle {
    precondition {
      condition     = local.origin_is_private_link || var.create_application_gateway
      error_message = "Front Door has no origin. Keep create_application_gateway = true, or set origin_private_link_resource_id."
    }
    precondition {
      condition     = !local.origin_is_private_link || var.origin_private_link_host_name != null
      error_message = "Set origin_private_link_host_name, e.g. <app-name>.azurewebsites.net, together with origin_private_link_resource_id."
    }
  }
}

# The public host name, with a certificate Front Door issues and renews itself.
# It is issued after you create the _dnsauth TXT record: see the outputs.
resource "azurerm_cdn_frontdoor_custom_domain" "this" {
  name                     = "app"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this.id
  host_name                = var.hostname

  tls {
    certificate_type = "ManagedCertificate"
    minimum_version  = "TLS12"
  }
}

# Accept HTTP only to redirect it; talk to the origin over HTTPS only.
resource "azurerm_cdn_frontdoor_route" "this" {
  name                            = "default"
  enabled                         = true
  cdn_frontdoor_endpoint_id       = azurerm_cdn_frontdoor_endpoint.this.id
  cdn_frontdoor_origin_group_id   = azurerm_cdn_frontdoor_origin_group.this.id
  cdn_frontdoor_origin_ids        = [azurerm_cdn_frontdoor_origin.this.id]
  cdn_frontdoor_custom_domain_ids = [azurerm_cdn_frontdoor_custom_domain.this.id]
  patterns_to_match               = ["/*"]
  supported_protocols             = ["Http", "Https"]
  https_redirect_enabled          = true
  forwarding_protocol             = "HttpsOnly"
  link_to_default_domain          = true
}

resource "azurerm_cdn_frontdoor_custom_domain_association" "this" {
  cdn_frontdoor_custom_domain_id = azurerm_cdn_frontdoor_custom_domain.this.id
  cdn_frontdoor_route_ids        = [azurerm_cdn_frontdoor_route.this.id]
}

# Put the WAF in front of both names: the custom domain and the endpoint's
# default *.azurefd.net name. A name left out would bypass the WAF.
resource "azurerm_cdn_frontdoor_security_policy" "this" {
  name                     = "waf"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this.id

  security_policies {
    firewall {
      cdn_frontdoor_firewall_policy_id = azurerm_cdn_frontdoor_firewall_policy.this.id

      association {
        patterns_to_match = ["/*"]

        domain {
          cdn_frontdoor_domain_id = azurerm_cdn_frontdoor_endpoint.this.id
        }
        domain {
          cdn_frontdoor_domain_id = azurerm_cdn_frontdoor_custom_domain.this.id
        }
      }
    }
  }
}
