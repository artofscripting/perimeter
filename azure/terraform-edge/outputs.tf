output "edge_vnet_id" {
  description = "The hub/edge VNet."
  value       = azurerm_virtual_network.edge.id
}

output "appgw_subnet_id" {
  description = "AppGatewaySubnet in the edge VNet."
  value       = azurerm_subnet.appgw.id
}

output "firewall_subnet_id" {
  description = "AzureFirewallSubnet in the edge VNet."
  value       = azurerm_subnet.firewall.id
}

output "application_gateway_id" {
  description = "The Application Gateway, when create_application_gateway is true."
  value       = var.create_application_gateway ? azurerm_application_gateway.this[0].id : null
}

output "application_gateway_public_ip" {
  description = "Public address of the gateway. A request sent straight to it, skipping Front Door, must be refused."
  value       = var.create_application_gateway ? azurerm_public_ip.agw[0].ip_address : null
}

output "application_gateway_waf_policy_id" {
  description = "The gateway's WAF policy, when create_application_gateway is true."
  value       = var.create_application_gateway ? azurerm_web_application_firewall_policy.agw[0].id : null
}

output "frontdoor_profile_id" {
  description = "The Front Door Premium profile."
  value       = azurerm_cdn_frontdoor_profile.this.id
}

output "frontdoor_id" {
  description = "The profile's Front Door ID: the value the gateway requires in the X-Azure-FDID header."
  value       = azurerm_cdn_frontdoor_profile.this.resource_guid
}

output "frontdoor_waf_policy_id" {
  description = "The Front Door WAF policy."
  value       = azurerm_cdn_frontdoor_firewall_policy.this.id
}

output "frontdoor_endpoint_host_name" {
  description = "The endpoint's *.azurefd.net name. Point a CNAME for the public host name at it."
  value       = azurerm_cdn_frontdoor_endpoint.this.host_name
}

output "custom_domain_validation_token" {
  description = "Value for the _dnsauth TXT record that proves you own the host name. The managed certificate is issued once it resolves."
  value       = azurerm_cdn_frontdoor_custom_domain.this.validation_token
}

output "firewall_private_ip" {
  description = "Private address of the firewall, the next hop of the app subnet's default route, when create_firewall is true."
  value       = var.create_firewall ? azurerm_firewall.this[0].ip_configuration[0].private_ip_address : null
}

output "firewall_policy_id" {
  description = "The Premium firewall policy, when create_firewall is true."
  value       = var.create_firewall ? azurerm_firewall_policy.this[0].id : null
}

output "egress_route_table_id" {
  description = "Route table on the app subnet, when create_firewall is true."
  value       = var.create_firewall ? azurerm_route_table.app_egress[0].id : null
}
