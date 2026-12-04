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
  subscription_id             = "00000000-0000-0000-0000-000000000000"
  ubuntu_admin_ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINCD7P3uVpYevQh35UrLaLElY2lYtvPNnenBpvk3R7mg test"
}

run "secure_ubuntu" {
  command = plan

  assert {
    condition     = azurerm_linux_virtual_machine.ubuntu[0].disable_password_authentication && azurerm_linux_virtual_machine.ubuntu[0].secure_boot_enabled && azurerm_linux_virtual_machine.ubuntu[0].vtpm_enabled && azurerm_network_interface.ubuntu[0].ip_configuration[0].public_ip_address_id == null
    error_message = "The Ubuntu VM needs key-only SSH, Trusted Launch and no public address."
  }
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.ubuntu[0].custom_data), "PasswordAuthentication no") && strcontains(base64decode(azurerm_linux_virtual_machine.ubuntu[0].custom_data), "ufw allow proto tcp from 198.51.100.7/32 to any port 22") && !strcontains(base64decode(azurerm_linux_virtual_machine.ubuntu[0].custom_data), "\r")
    error_message = "cloud-init must harden SSH and repeat the allowlist in ufw, with LF line endings."
  }
  assert {
    condition     = !azurerm_monitor_data_collection_endpoint.this[0].public_network_access_enabled && azurerm_monitor_data_collection_rule_association.ubuntu_endpoint[0].name == "configurationAccessEndpoint" && contains(azurerm_monitor_data_collection_rule.ubuntu_syslog[0].data_sources[0].syslog[0].facility_names, "auth")
    error_message = "The agent must fetch configuration through a private endpoint and collect auth syslog."
  }
  assert {
    condition     = azurerm_virtual_machine_extension.monitor_agent[0].type == "AzureMonitorLinuxAgent" && azurerm_monitor_private_link_scoped_service.endpoint[0].name == "data-collection-endpoint"
    error_message = "The Azure Monitor Agent must be installed and its endpoint added to the Private Link scope."
  }
}

run "single_known_network" {
  command = plan
  variables {
    allowlist = ["203.0.113.0/25"]
  }
  assert {
    condition     = length(azurerm_ip_group.allowlist.cidrs) == 1 && !strcontains(base64decode(azurerm_linux_virtual_machine.ubuntu[0].custom_data), "198.51.100.7/32")
    error_message = "One known network must be enough, and removed entries must leave the host firewall too."
  }
}

run "ubuntu_needs_key" {
  command = plan
  variables {
    ubuntu_admin_ssh_public_key = null
  }
  expect_failures = [azurerm_linux_virtual_machine.ubuntu]
}

run "ubuntu_disabled" {
  command = plan
  variables {
    create_ubuntu               = false
    ubuntu_admin_ssh_public_key = null
  }
  assert {
    condition     = length(azurerm_linux_virtual_machine.ubuntu) == 0 && length(azurerm_monitor_data_collection_rule.ubuntu_syslog) == 0 && output.ubuntu_vm_id == null
    error_message = "create_ubuntu = false must remove the VM and its log shipping."
  }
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
    condition     = length(azurerm_network_watcher_flow_log.this) == 0 && length(azurerm_log_analytics_workspace.this) == 0 && length(azurerm_private_dns_zone.logging_blob) == 0 && output.log_analytics_workspace_id == null && length(azurerm_virtual_machine_extension.monitor_agent) == 0 && length(azurerm_linux_virtual_machine.ubuntu) == 1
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
