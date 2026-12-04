output "resource_group_name" {
  description = "Resource group that holds the baseline."
  value       = azurerm_resource_group.this.name
}

output "vnet_id" {
  description = "The private VNet."
  value       = azurerm_virtual_network.this.id
}

output "app_subnet_id" {
  description = "Subnet for private workloads."
  value       = azurerm_subnet.app.id
}

output "pe_subnet_id" {
  description = "Subnet for private endpoints."
  value       = azurerm_subnet.pe.id
}

output "allowlist_ip_group_id" {
  description = "The IP Group. Reference this from Azure Firewall rules."
  value       = azurerm_ip_group.allowlist.id
}

output "storage_account_name" {
  description = "Name of the private storage account, when create_storage is true."
  value       = var.create_storage ? azurerm_storage_account.this[0].name : null
}

output "sql_server_fqdn" {
  description = "Host name of the private SQL server, when create_sql is true. It resolves to a private address inside the VNet."
  value       = var.create_sql ? azurerm_mssql_server.this[0].fully_qualified_domain_name : null
}

output "private_endpoint_addresses" {
  description = "Private IP address of each endpoint, keyed by service."
  value       = { for k, pe in azurerm_private_endpoint.this : k => pe.private_service_connection[0].private_ip_address }
}

output "conditional_access_policy_id" {
  description = "The block policy, when create_conditional_access is true."
  value       = var.create_conditional_access ? azuread_conditional_access_policy.block_management[0].id : null
}
