mock_provider "azurerm" {}

variables {
  subscription_id                         = "00000000-0000-0000-0000-000000000000"
  app_vnet_id                             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.Network/virtualNetworks/vnet-perimeter"
  app_subnet_id                           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.Network/virtualNetworks/vnet-perimeter/subnets/snet-app"
  log_analytics_workspace_id              = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.OperationalInsights/workspaces/log-perimeter"
  backend_address                         = "10.0.1.10"
  gateway_certificate_key_vault_secret_id = "https://kv-perimeter.vault.azure.net/secrets/app-example-com"
  gateway_identity_id                     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-agw"
}

run "hub_network" {
  command = plan

  assert {
    condition     = azurerm_virtual_network.edge.address_space == toset(["10.1.0.0/16"]) && azurerm_subnet.appgw.name == "AppGatewaySubnet" && azurerm_subnet.appgw.address_prefixes[0] == "10.1.0.0/24" && azurerm_subnet.firewall.name == "AzureFirewallSubnet" && azurerm_subnet.firewall.address_prefixes[0] == "10.1.1.0/26"
    error_message = "The hub VNet needs the two subnets Azure names for the gateway and the firewall."
  }
  assert {
    condition     = azurerm_virtual_network_peering.edge_to_app.remote_virtual_network_id == var.app_vnet_id && azurerm_virtual_network_peering.edge_to_app.allow_virtual_network_access && azurerm_virtual_network_peering.app_to_edge.virtual_network_name == "vnet-perimeter" && azurerm_virtual_network_peering.app_to_edge.allow_virtual_network_access
    error_message = "The hub and the baseline VNet must be peered in both directions."
  }
}

run "web_gateway" {
  command = plan

  assert {
    condition     = azurerm_application_gateway.this[0].sku[0].name == "WAF_v2" && azurerm_application_gateway.this[0].sku[0].tier == "WAF_v2"
    error_message = "The gateway must be WAF_v2: no other tier carries the WAF."
  }
  assert {
    condition     = azurerm_web_application_firewall_policy.agw[0].policy_settings[0].enabled && azurerm_web_application_firewall_policy.agw[0].policy_settings[0].mode == "Prevention" && azurerm_web_application_firewall_policy.agw[0].managed_rules[0].managed_rule_set[0].type == "OWASP" && azurerm_web_application_firewall_policy.agw[0].managed_rules[0].managed_rule_set[0].version == "3.2"
    error_message = "The gateway's WAF policy must be enabled, in Prevention mode, with the OWASP managed rule set."
  }
  assert {
    condition     = one(azurerm_application_gateway.this[0].http_listener).protocol == "Https" && one(azurerm_application_gateway.this[0].ssl_certificate).key_vault_secret_id == var.gateway_certificate_key_vault_secret_id && one(azurerm_application_gateway.this[0].ssl_certificate).data == null && azurerm_application_gateway.this[0].identity[0].type == "UserAssigned" && azurerm_application_gateway.this[0].ssl_policy[0].policy_name == "AppGwSslPolicy20220101"
    error_message = "The listener must be HTTPS with a TLS 1.2 policy, and take its certificate from Key Vault, not from a local file."
  }
  assert {
    condition     = one(azurerm_application_gateway.this[0].backend_http_settings).protocol == "Https" && one(azurerm_application_gateway.this[0].backend_address_pool).ip_addresses == toset(["10.0.1.10"]) && length(azurerm_application_gateway.this[0].frontend_ip_configuration) == 1
    error_message = "The gateway must reach the private app over HTTPS and have a single frontend."
  }
  assert {
    condition     = azurerm_network_security_rule.allow_appgw_https[0].network_security_group_name == "nsg-app" && azurerm_network_security_rule.allow_appgw_https[0].access == "Allow" && azurerm_network_security_rule.allow_appgw_https[0].source_address_prefix == "10.1.0.0/24" && azurerm_network_security_rule.allow_appgw_https[0].destination_port_range == "443" && azurerm_network_security_rule.allow_appgw_https[0].protocol == "Tcp" && azurerm_network_security_rule.allow_appgw_https[0].priority < 4096
    error_message = "The baseline NSG must admit the gateway subnet on 443 only, ahead of its deny-all rule."
  }
}

run "gateway_locked_to_front_door" {
  command = plan

  assert {
    condition     = length(azurerm_network_security_group.agw) == 1 && length(azurerm_subnet_network_security_group_association.agw) == 1
    error_message = "When the gateway is the Front Door origin, its subnet needs the NSG from section 5."
  }
  assert {
    condition     = azurerm_network_security_rule.agw["allow-frontdoor-https"].source_address_prefix == "AzureFrontDoor.Backend" && azurerm_network_security_rule.agw["allow-frontdoor-https"].destination_port_range == "443" && azurerm_network_security_rule.agw["allow-frontdoor-https"].access == "Allow" && azurerm_network_security_rule.agw["allow-frontdoor-https"].direction == "Inbound"
    error_message = "The gateway subnet must admit 443 from AzureFrontDoor.Backend."
  }
  assert {
    condition     = toset([for r in azurerm_network_security_rule.agw : r.source_address_prefix if r.access == "Allow"]) == toset(["AzureFrontDoor.Backend", "GatewayManager", "AzureLoadBalancer"]) && alltrue([for r in azurerm_network_security_rule.agw : r.source_address_prefix == "AzureFrontDoor.Backend" if r.access == "Allow" && r.destination_port_range == "443"]) && azurerm_network_security_rule.agw["allow-gateway-manager"].destination_port_range == "65200-65535"
    error_message = "Only Front Door may reach 443; the other allows are Azure's own management and probe sources."
  }
  assert {
    condition     = azurerm_network_security_rule.agw["deny-all-inbound"].access == "Deny" && azurerm_network_security_rule.agw["deny-all-inbound"].priority == 4096 && azurerm_network_security_rule.agw["deny-all-inbound"].source_address_prefix == "*" && azurerm_network_security_rule.agw["deny-all-inbound"].destination_port_range == "*" && azurerm_network_security_rule.agw["deny-all-inbound"].protocol == "*" && alltrue([for r in azurerm_network_security_rule.agw : r.direction == "Inbound"])
    error_message = "The gateway subnet's NSG must end in a deny-all at priority 4096, and must not restrict outbound traffic."
  }
  assert {
    condition     = length(azurerm_web_application_firewall_policy.agw[0].custom_rules) == 1 && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].action == "Block" && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].rule_type == "MatchRule" && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].match_conditions[0].match_variables[0].variable_name == "RequestHeaders" && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].match_conditions[0].match_variables[0].selector == "X-Azure-FDID" && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].match_conditions[0].operator == "Equal" && azurerm_web_application_firewall_policy.agw[0].custom_rules[0].match_conditions[0].negation_condition
    error_message = "The gateway's WAF must block any request whose X-Azure-FDID header is not this profile's ID."
  }
}

run "front_door" {
  command = plan

  assert {
    condition     = azurerm_cdn_frontdoor_profile.this.sku_name == "Premium_AzureFrontDoor" && azurerm_cdn_frontdoor_firewall_policy.this.sku_name == "Premium_AzureFrontDoor" && azurerm_cdn_frontdoor_firewall_policy.this.enabled && azurerm_cdn_frontdoor_firewall_policy.this.mode == "Prevention"
    error_message = "Front Door and its WAF policy must be Premium, and the policy enabled in Prevention mode."
  }
  assert {
    condition     = length(azurerm_cdn_frontdoor_firewall_policy.this.managed_rule) == 2 && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.managed_rule : r if r.type == "Microsoft_DefaultRuleSet"]).version == "2.1" && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.managed_rule : r if r.type == "Microsoft_DefaultRuleSet"]).action == "Block" && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.managed_rule : r if r.type == "Microsoft_BotManagerRuleSet"]).version == "1.0"
    error_message = "The Front Door WAF needs the default rule set 2.1 in Block and the bot manager rule set 1.0."
  }
  assert {
    condition     = one([for r in azurerm_cdn_frontdoor_firewall_policy.this.custom_rule : r if r.type == "RateLimitRule"]).rate_limit_threshold == 1000 && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.custom_rule : r if r.type == "RateLimitRule"]).rate_limit_duration_in_minutes == 1 && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.custom_rule : r if r.type == "RateLimitRule"]).action == "Block" && one([for r in azurerm_cdn_frontdoor_firewall_policy.this.custom_rule : r if r.type == "RateLimitRule"]).enabled
    error_message = "The Front Door WAF needs the rate-limit rule: block above 1,000 requests a minute."
  }
  assert {
    condition     = azurerm_cdn_frontdoor_route.this.https_redirect_enabled && azurerm_cdn_frontdoor_route.this.forwarding_protocol == "HttpsOnly" && azurerm_cdn_frontdoor_route.this.supported_protocols == toset(["Http", "Https"]) && azurerm_cdn_frontdoor_route.this.enabled
    error_message = "The route must redirect HTTP to HTTPS and reach the origin over HTTPS only."
  }
  assert {
    condition     = azurerm_cdn_frontdoor_custom_domain.this.host_name == "app.example.com" && azurerm_cdn_frontdoor_custom_domain.this.tls[0].certificate_type == "ManagedCertificate" && azurerm_cdn_frontdoor_custom_domain.this.tls[0].minimum_version == "TLS12"
    error_message = "The custom domain needs a managed certificate and TLS 1.2 as the minimum."
  }
  assert {
    condition     = length(azurerm_cdn_frontdoor_security_policy.this.security_policies[0].firewall[0].association[0].domain) == 2 && azurerm_cdn_frontdoor_security_policy.this.security_policies[0].firewall[0].association[0].patterns_to_match == tolist(["/*"])
    error_message = "The security policy must put the WAF in front of both the endpoint and the custom domain, on every path."
  }
  assert {
    condition     = length(azurerm_cdn_frontdoor_origin.this.private_link) == 0 && azurerm_cdn_frontdoor_origin.this.origin_host_header == "app.example.com" && azurerm_cdn_frontdoor_origin.this.certificate_name_check_enabled
    error_message = "By default the origin is the gateway, addressed with the public host name and a checked certificate."
  }
}

run "firewall_off_by_default" {
  command = plan

  assert {
    condition     = length(azurerm_firewall.this) == 0 && length(azurerm_firewall_policy.this) == 0 && length(azurerm_firewall_policy_rule_collection_group.egress) == 0 && length(azurerm_public_ip.firewall) == 0
    error_message = "The firewall and its policy must be absent unless create_firewall is true."
  }
  assert {
    condition     = length(azurerm_route_table.app_egress) == 0 && length(azurerm_route.default_to_firewall) == 0 && length(azurerm_subnet_route_table_association.app) == 0 && length(azurerm_monitor_diagnostic_setting.firewall) == 0
    error_message = "Without the firewall the app subnet must keep its routes, and nothing may refer to the firewall."
  }
  assert {
    condition     = output.firewall_private_ip == null && output.firewall_policy_id == null && output.egress_route_table_id == null
    error_message = "The firewall outputs must be null when it is not created."
  }
}

run "firewall_on" {
  command = plan
  variables {
    create_firewall = true
  }

  assert {
    condition     = azurerm_firewall.this[0].sku_tier == "Premium" && azurerm_firewall.this[0].sku_name == "AZFW_VNet" && azurerm_firewall_policy.this[0].sku == "Premium"
    error_message = "The firewall and its policy must both be Premium: IDPS needs it."
  }
  assert {
    condition     = azurerm_firewall_policy.this[0].intrusion_detection[0].mode == "Deny" && azurerm_firewall_policy.this[0].threat_intelligence_mode == "Deny"
    error_message = "IDPS and threat intelligence must deny, not only alert."
  }
  assert {
    condition     = length(azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection) == 1 && azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].action == "Allow" && length(azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule) == 1 && azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule[0].source_addresses == tolist(["10.0.0.0/16"])
    error_message = "The one allow rule must apply to the baseline range only."
  }
  assert {
    condition     = azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule[0].destination_fqdns == tolist(["api.stripe.com", "*.blob.core.windows.net"]) && length(azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule[0].protocols) == 1 && azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule[0].protocols[0].type == "Https" && azurerm_firewall_policy_rule_collection_group.egress[0].application_rule_collection[0].rule[0].protocols[0].port == 443 && length(azurerm_firewall_policy_rule_collection_group.egress[0].network_rule_collection) == 0
    error_message = "Egress must be HTTPS to the FQDN allowlist and nothing else."
  }
  assert {
    condition     = azurerm_route.default_to_firewall[0].address_prefix == "0.0.0.0/0" && azurerm_route.default_to_firewall[0].next_hop_type == "VirtualAppliance" && azurerm_subnet_route_table_association.app[0].subnet_id == var.app_subnet_id && azurerm_route_table.app_egress[0].bgp_route_propagation_enabled
    error_message = "The app subnet's default route must point at the firewall, with gateway route propagation left on."
  }
}

run "edge_logging" {
  command = plan
  variables {
    create_firewall = true
  }

  assert {
    condition     = length(azurerm_monitor_diagnostic_setting.frontdoor) == 1 && length(azurerm_monitor_diagnostic_setting.gateway) == 1 && length(azurerm_monitor_diagnostic_setting.firewall) == 1
    error_message = "Front Door, the gateway and the firewall each need a diagnostic setting."
  }
  assert {
    condition     = azurerm_monitor_diagnostic_setting.frontdoor[0].log_analytics_workspace_id == var.log_analytics_workspace_id && azurerm_monitor_diagnostic_setting.gateway[0].log_analytics_workspace_id == var.log_analytics_workspace_id && azurerm_monitor_diagnostic_setting.firewall[0].log_analytics_workspace_id == var.log_analytics_workspace_id && one(azurerm_monitor_diagnostic_setting.frontdoor[0].enabled_log).category_group == "allLogs"
    error_message = "Edge logs must go to the baseline workspace, every category."
  }
}

run "logging_skipped_without_workspace" {
  command = plan
  variables {
    log_analytics_workspace_id = null
  }

  assert {
    condition     = length(azurerm_monitor_diagnostic_setting.frontdoor) == 0 && length(azurerm_monitor_diagnostic_setting.gateway) == 0 && length(azurerm_application_gateway.this) == 1
    error_message = "Without a workspace the edge must still build, minus its diagnostic settings."
  }
}

run "private_link_origin" {
  command = plan
  variables {
    create_application_gateway              = false
    backend_address                         = null
    gateway_certificate_key_vault_secret_id = null
    gateway_identity_id                     = null
    origin_private_link_resource_id         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.Web/sites/app-perimeter"
    origin_private_link_host_name           = "app-perimeter.azurewebsites.net"
  }

  assert {
    condition     = azurerm_cdn_frontdoor_origin.this.private_link[0].private_link_target_id == var.origin_private_link_resource_id && azurerm_cdn_frontdoor_origin.this.private_link[0].target_type == "sites" && azurerm_cdn_frontdoor_origin.this.host_name == "app-perimeter.azurewebsites.net" && azurerm_cdn_frontdoor_origin.this.certificate_name_check_enabled
    error_message = "With a Private Link resource ID, Front Door must reach the App Service over Private Link."
  }
  assert {
    condition     = length(azurerm_application_gateway.this) == 0 && length(azurerm_public_ip.agw) == 0 && length(azurerm_web_application_firewall_policy.agw) == 0 && length(azurerm_network_security_rule.allow_appgw_https) == 0 && length(azurerm_network_security_group.agw) == 0 && length(azurerm_network_security_rule.agw) == 0 && output.application_gateway_public_ip == null
    error_message = "Without the gateway there must be no public IP, no gateway rule on the baseline NSG and no gateway outputs."
  }
  assert {
    condition     = azurerm_cdn_frontdoor_profile.this.sku_name == "Premium_AzureFrontDoor" && length(azurerm_cdn_frontdoor_security_policy.this.security_policies[0].firewall[0].association[0].domain) == 2 && azurerm_cdn_frontdoor_route.this.https_redirect_enabled
    error_message = "The Front Door WAF and HTTPS redirect must stay in place whatever the origin."
  }
}

run "fqdn_backend" {
  command = plan
  variables {
    backend_address = "app-perimeter.privatelink.azurewebsites.net"
  }

  assert {
    condition     = one(azurerm_application_gateway.this[0].backend_address_pool).fqdns == toset(["app-perimeter.privatelink.azurewebsites.net"]) && one(azurerm_application_gateway.this[0].backend_http_settings).pick_host_name_from_backend_address
    error_message = "An FQDN backend must be addressed by its own name."
  }
}

run "detection_mode_is_a_choice" {
  command = plan
  variables {
    gateway_waf_mode = "Detection"
  }

  assert {
    condition     = azurerm_web_application_firewall_policy.agw[0].policy_settings[0].mode == "Detection" && length(azurerm_web_application_firewall_policy.agw[0].custom_rules) == 1
    error_message = "Detection mode must be available for tuning, without dropping the Front Door ID rule."
  }
}

# ------------------------------------------------------------------ combinations that must be refused
run "no_origin" {
  command = plan
  variables {
    create_application_gateway = false
  }
  expect_failures = [azurerm_cdn_frontdoor_origin.this]
}

run "unlocked_gateway_beside_private_link" {
  command = plan
  variables {
    origin_private_link_resource_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.Web/sites/app-perimeter"
    origin_private_link_host_name   = "app-perimeter.azurewebsites.net"
  }
  expect_failures = [azurerm_application_gateway.this]
}

run "private_link_needs_host_name" {
  command = plan
  variables {
    create_application_gateway      = false
    origin_private_link_resource_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-perimeter/providers/Microsoft.Web/sites/app-perimeter"
  }
  expect_failures = [azurerm_cdn_frontdoor_origin.this]
}

run "gateway_needs_backend" {
  command = plan
  variables {
    backend_address = null
  }
  expect_failures = [azurerm_application_gateway.this]
}

run "gateway_needs_key_vault_certificate" {
  command = plan
  variables {
    gateway_certificate_key_vault_secret_id = null
  }
  expect_failures = [azurerm_application_gateway.this]
}

run "overlapping_ranges" {
  command = plan
  variables {
    edge_vnet_cidr = "10.0.128.0/17"
  }
  expect_failures = [azurerm_virtual_network.edge]
}

run "firewall_subnet_too_small" {
  command = plan
  variables {
    firewall_subnet_cidr = "10.1.1.0/27"
  }
  expect_failures = [var.firewall_subnet_cidr]
}

run "wildcard_fqdn_refused" {
  command = plan
  variables {
    create_firewall        = true
    firewall_allowed_fqdns = ["*"]
  }
  expect_failures = [var.firewall_allowed_fqdns]
}
