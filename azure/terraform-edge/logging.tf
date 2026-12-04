# ------------------------------------------------------------------ edge logging
# "Enable edge logging" in the guide: one diagnostic setting per deployed
# service, all to the baseline's private Log Analytics workspace. Each sends
# every log category the service offers; review the volume before you keep it.
locals {
  ship_edge_logs = var.log_analytics_workspace_id != null
}

# Front Door access, health-probe and WAF logs. The WAF log is configured on
# the profile, not on the WAF policy. Front Door writes to AzureDiagnostics.
resource "azurerm_monitor_diagnostic_setting" "frontdoor" {
  count = local.ship_edge_logs ? 1 : 0

  name                       = "${var.name}-edge-logs"
  target_resource_id         = azurerm_cdn_frontdoor_profile.this.id
  log_analytics_workspace_id = var.log_analytics_workspace_id

  enabled_log {
    category_group = "allLogs"
  }
}

# Resource-specific tables: AGWAccessLogs, AGWFirewallLogs.
resource "azurerm_monitor_diagnostic_setting" "gateway" {
  count = local.ship_edge_logs && var.create_application_gateway ? 1 : 0

  name                           = "${var.name}-edge-logs"
  target_resource_id             = azurerm_application_gateway.this[0].id
  log_analytics_workspace_id     = var.log_analytics_workspace_id
  log_analytics_destination_type = "Dedicated"

  enabled_log {
    category_group = "allLogs"
  }
}

# Resource-specific tables: AZFWApplicationRule, AZFWNetworkRule, AZFWIdpsSignature.
resource "azurerm_monitor_diagnostic_setting" "firewall" {
  count = local.ship_edge_logs && var.create_firewall ? 1 : 0

  name                           = "${var.name}-edge-logs"
  target_resource_id             = azurerm_firewall.this[0].id
  log_analytics_workspace_id     = var.log_analytics_workspace_id
  log_analytics_destination_type = "Dedicated"

  enabled_log {
    category_group = "allLogs"
  }
}
