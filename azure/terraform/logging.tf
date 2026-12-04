resource "azurerm_log_analytics_workspace" "this" {
  count = var.enable_logging ? 1 : 0

  name                            = "log-${var.name}"
  location                        = azurerm_resource_group.this.location
  resource_group_name             = azurerm_resource_group.this.name
  sku                             = "PerGB2018"
  retention_in_days               = var.log_retention_days
  internet_ingestion_access_type  = "Disabled"
  internet_query_access_type      = "Disabled"
  local_authentication_enabled    = false
  allow_resource_only_permissions = false
}

resource "azurerm_monitor_private_link_scope" "this" {
  count = var.enable_logging ? 1 : 0

  name                  = "ampls-${var.name}"
  resource_group_name   = azurerm_resource_group.this.name
  ingestion_access_mode = "PrivateOnly"
  query_access_mode     = "PrivateOnly"
}

resource "azurerm_monitor_private_link_scoped_service" "workspace" {
  count = var.enable_logging ? 1 : 0

  name                = "workspace"
  resource_group_name = azurerm_resource_group.this.name
  scope_name          = azurerm_monitor_private_link_scope.this[0].name
  linked_resource_id  = azurerm_log_analytics_workspace.this[0].id
}

resource "azurerm_private_dns_zone" "monitor" {
  for_each = var.enable_logging ? toset([
    "privatelink.monitor.azure.com",
    "privatelink.oms.opinsights.azure.com",
    "privatelink.ods.opinsights.azure.com",
    "privatelink.agentsvc.azure-automation.net",
  ]) : toset([])

  name                = each.value
  resource_group_name = azurerm_resource_group.this.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "monitor" {
  for_each = azurerm_private_dns_zone.monitor

  name                 = "link-monitor"
  private_dns_zone_id  = each.value.id
  virtual_network_id   = azurerm_virtual_network.this.id
  registration_enabled = false
}

# Reuse the workload blob zone when it exists; one VNet cannot link two zones
# with the same name.
resource "azurerm_private_dns_zone" "logging_blob" {
  count = var.enable_logging && !var.create_storage ? 1 : 0

  name                = "privatelink.blob.core.windows.net"
  resource_group_name = azurerm_resource_group.this.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "logging_blob" {
  count = var.enable_logging && !var.create_storage ? 1 : 0

  name                 = "link-logging-blob"
  private_dns_zone_id  = azurerm_private_dns_zone.logging_blob[0].id
  virtual_network_id   = azurerm_virtual_network.this.id
  registration_enabled = false
}

locals {
  logging_blob_zone_id = var.enable_logging ? (
    var.create_storage ? azurerm_private_dns_zone.this["blob"].id : azurerm_private_dns_zone.logging_blob[0].id
  ) : null
}

resource "azurerm_private_endpoint" "monitor" {
  count = var.enable_logging ? 1 : 0

  name                = "pe-monitor"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  subnet_id           = azurerm_subnet.pe.id

  private_service_connection {
    name                           = "monitor-conn"
    private_connection_resource_id = azurerm_monitor_private_link_scope.this[0].id
    subresource_names              = ["azuremonitor"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "zg-monitor"
    private_dns_zone_ids = concat([for z in azurerm_private_dns_zone.monitor : z.id], [local.logging_blob_zone_id])
  }

  depends_on = [azurerm_monitor_private_link_scoped_service.workspace, azurerm_monitor_private_link_scoped_service.endpoint]
}

resource "azurerm_monitor_diagnostic_setting" "activity" {
  count = var.enable_logging ? 1 : 0

  name                       = "${var.name}-activity"
  target_resource_id         = "/subscriptions/${var.subscription_id}"
  log_analytics_workspace_id = azurerm_log_analytics_workspace.this[0].id

  dynamic "enabled_log" {
    for_each = toset(["Administrative", "Security", "ServiceHealth", "Alert", "Recommendation", "Policy", "Autoscale", "ResourceHealth"])
    content {
      category = enabled_log.value
    }
  }
}

resource "azurerm_monitor_diagnostic_setting" "storage" {
  count = var.enable_logging && var.create_storage ? 1 : 0

  name                           = "${var.name}-blob-access"
  target_resource_id             = "${azurerm_storage_account.this[0].id}/blobServices/default"
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.this[0].id
  log_analytics_destination_type = "Dedicated"

  dynamic "enabled_log" {
    for_each = toset(["StorageRead", "StorageWrite", "StorageDelete"])
    content {
      category = enabled_log.value
    }
  }
}

data "azurerm_network_watcher" "this" {
  count = var.enable_logging ? 1 : 0

  name                = var.network_watcher_name == null ? "NetworkWatcher_${var.location}" : var.network_watcher_name
  resource_group_name = var.network_watcher_resource_group_name

  depends_on = [azurerm_virtual_network.this]
}

# Network Watcher requires trusted-service delivery. This dedicated account is
# the exception; workload storage retains public_network_access = "Disabled".
resource "azurerm_storage_account" "flow" {
  count = var.enable_logging ? 1 : 0

  name                            = "fl${local.compact_name}${random_string.suffix.result}"
  resource_group_name             = azurerm_resource_group.this.name
  location                        = azurerm_resource_group.this.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  public_network_access           = "Enabled"
  allow_nested_items_to_be_public = false

  network_rules {
    default_action = "Deny"
    bypass         = ["AzureServices"]
  }
}

resource "azurerm_private_endpoint" "flow" {
  count = var.enable_logging ? 1 : 0

  name                = "pe-flow-logs"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  subnet_id           = azurerm_subnet.pe.id

  private_service_connection {
    name                           = "flow-logs-conn"
    private_connection_resource_id = azurerm_storage_account.flow[0].id
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "zg-flow-logs"
    private_dns_zone_ids = [local.logging_blob_zone_id]
  }
}

resource "azurerm_network_watcher_flow_log" "this" {
  count = var.enable_logging ? 1 : 0

  name                 = "${var.name}-vnet-flow"
  network_watcher_name = data.azurerm_network_watcher.this[0].name
  resource_group_name  = data.azurerm_network_watcher.this[0].resource_group_name
  target_resource_id   = azurerm_virtual_network.this.id
  storage_account_id   = azurerm_storage_account.flow[0].id
  enabled              = true
  version              = 2

  retention_policy {
    enabled = true
    days    = var.log_retention_days
  }
}
