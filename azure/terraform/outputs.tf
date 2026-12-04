output "resource_group_name" {
  description = "Resource group that holds the baseline."
  value       = azurerm_resource_group.this.name
}

output "vnet_id" {
  description = "The private VNet."
  value       = azurerm_virtual_network.this.id
}

output "vnet_cidr" {
  description = "Address space of the VNet. The public-edge module takes it as app_vnet_cidr."
  value       = var.vnet_cidr
}

output "app_nsg_name" {
  description = "Network security group on the app subnet. The public-edge module takes it as app_nsg_name."
  value       = azurerm_network_security_group.app.name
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

output "ubuntu_vm_id" {
  description = "The secure Ubuntu VM."
  value       = var.create_ubuntu ? azurerm_linux_virtual_machine.ubuntu[0].id : null
}

output "ubuntu_private_ip" {
  description = "Private address of the Ubuntu VM. Reach it over your VPN or ExpressRoute from an allowlisted network."
  value       = var.create_ubuntu ? azurerm_linux_virtual_machine.ubuntu[0].private_ip_address : null
}

output "ubuntu_data_collection_rule_id" {
  description = "Data collection rule sending the VM's syslog to the workspace."
  value       = local.ship_ubuntu_logs ? azurerm_monitor_data_collection_rule.ubuntu_syslog[0].id : null
}

output "log_analytics_workspace_id" {
  description = "Private Log Analytics workspace resource ID for additional diagnostic settings."
  value       = var.enable_logging ? azurerm_log_analytics_workspace.this[0].id : null
}

output "log_analytics_customer_id" {
  description = "Workspace GUID for queries from a private, authorized client."
  value       = var.enable_logging ? azurerm_log_analytics_workspace.this[0].workspace_id : null
}

output "flow_log_storage_account_name" {
  description = "Dedicated flow-log account. Read blobs through its private endpoint with Entra RBAC."
  value       = var.enable_logging ? azurerm_storage_account.flow[0].name : null
}

output "vnet_flow_log_id" {
  description = "Flow log in the regional Network Watcher's resource group."
  value       = var.enable_logging ? azurerm_network_watcher_flow_log.this[0].id : null
}
