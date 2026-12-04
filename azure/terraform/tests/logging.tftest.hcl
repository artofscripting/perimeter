mock_provider "azurerm" {
  mock_data "azurerm_network_watcher" {
    defaults = {
      name                = "NetworkWatcher_eastus"
      resource_group_name = "NetworkWatcherRG"
      location            = "eastus"
    }
  }
}
mock_provider "azuread" {}
mock_provider "random" {}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000000"
}

run "logging_defaults" {
  command = plan

  assert {
    condition     = azurerm_log_analytics_workspace.this[0].retention_in_days == 30 && azurerm_log_analytics_workspace.this[0].internet_query_access_type == "Disabled" && azurerm_log_analytics_workspace.this[0].internet_ingestion_access_type == "Disabled"
    error_message = "The workspace must have explicit retention and no public query or ingestion access."
  }
  assert {
    condition     = azurerm_monitor_private_link_scope.this[0].query_access_mode == "PrivateOnly" && azurerm_monitor_private_link_scope.this[0].ingestion_access_mode == "PrivateOnly" && length(azurerm_private_dns_zone.monitor) == 4 && length(azurerm_private_dns_zone.logging_blob) == 0
    error_message = "Monitor must use Private Link and reuse the existing workload Blob DNS zone."
  }
  assert {
    condition     = azurerm_network_watcher_flow_log.this[0].version == 2 && azurerm_network_watcher_flow_log.this[0].enabled && length(azurerm_monitor_diagnostic_setting.activity[0].enabled_log) == 8
    error_message = "VNet flow logs and all Activity Log categories must be enabled."
  }
  assert {
    condition     = azurerm_storage_account.this[0].public_network_access == "Disabled" && azurerm_storage_account.flow[0].network_rules[0].default_action == "Deny" && contains(azurerm_storage_account.flow[0].network_rules[0].bypass, "AzureServices") && length(azurerm_private_endpoint.flow) == 1
    error_message = "Logging must not open workload storage or permit arbitrary public log storage clients."
  }
}

run "without_workload_storage" {
  command = plan
  variables {
    create_storage = false
  }
  assert {
    condition     = length(azurerm_private_dns_zone.logging_blob) == 1 && length(azurerm_monitor_diagnostic_setting.storage) == 0 && length(azurerm_private_endpoint.monitor) == 1
    error_message = "Logging needs its Blob DNS zone even when workload storage is disabled."
  }
}

run "logging_disabled" {
  command = plan
  variables {
    enable_logging = false
    create_storage = false
  }
  assert {
    condition     = length(azurerm_network_watcher_flow_log.this) == 0 && length(azurerm_log_analytics_workspace.this) == 0 && length(azurerm_private_dns_zone.logging_blob) == 0 && output.log_analytics_workspace_id == null
    error_message = "Disabling logging must remove logging resources without invalid optional references."
  }
}

run "invalid_retention" {
  command = plan
  variables {
    log_retention_days = 29
  }
  expect_failures = [var.log_retention_days]
}
