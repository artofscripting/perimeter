# Azure private baseline: one VNet, one allowlist, every service reached privately.
# Mirrors sections 1 to 6 of ../README.md.

resource "azurerm_resource_group" "this" {
  name     = var.resource_group_name
  location = var.location
}

# ------------------------------------------------------------------ network
resource "azurerm_virtual_network" "this" {
  name                = "vnet-${var.name}"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  address_space       = [var.vnet_cidr]
}

resource "azurerm_subnet" "app" {
  name                            = "snet-app"
  resource_group_name             = azurerm_resource_group.this.name
  virtual_network_name            = azurerm_virtual_network.this.name
  address_prefixes                = [var.app_subnet_cidr]
  default_outbound_access_enabled = false # no implicit route to the internet
}

resource "azurerm_subnet" "pe" {
  name                              = "snet-pe"
  resource_group_name               = azurerm_resource_group.this.name
  virtual_network_name              = azurerm_virtual_network.this.name
  address_prefixes                  = [var.pe_subnet_cidr]
  default_outbound_access_enabled   = false
  private_endpoint_network_policies = "Enabled" # so NSG rules apply to private endpoints
}

# ------------------------------------------------------------------ the allowlist
# The one object that defines the perimeter. Azure Firewall rules can reference
# it directly; the NSG rule below is fed from the same variable.
resource "azurerm_ip_group" "allowlist" {
  name                = "ipg-${var.name}-allowlist"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  cidrs               = var.allowlist
}

# ------------------------------------------------------------------ network security group
resource "azurerm_network_security_group" "app" {
  name                = "nsg-app"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
}

resource "azurerm_network_security_rule" "allow_allowlist" {
  name                        = "allow-allowlist"
  priority                    = 100
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_address_prefixes     = var.allowlist
  source_port_range           = "*"
  destination_address_prefix  = "*"
  destination_port_ranges     = var.allowed_ports
  resource_group_name         = azurerm_resource_group.this.name
  network_security_group_name = azurerm_network_security_group.app.name
}

# Explicit deny over Azure's built-in allows. It also blocks traffic from other
# subnets and load balancer probes: add an allow for the VirtualNetwork tag
# above it if your workloads talk to each other.
resource "azurerm_network_security_rule" "deny_all_inbound" {
  name                        = "deny-all-inbound"
  priority                    = 4096
  direction                   = "Inbound"
  access                      = "Deny"
  protocol                    = "*"
  source_address_prefix       = "*"
  source_port_range           = "*"
  destination_address_prefix  = "*"
  destination_port_range      = "*"
  resource_group_name         = azurerm_resource_group.this.name
  network_security_group_name = azurerm_network_security_group.app.name
}

resource "azurerm_subnet_network_security_group_association" "app" {
  subnet_id                 = azurerm_subnet.app.id
  network_security_group_id = azurerm_network_security_group.app.id
}

# ------------------------------------------------------------------ private services
resource "random_string" "suffix" {
  length  = 6
  upper   = false
  special = false
}

locals {
  # storage account names allow lowercase letters and digits only, 24 at most
  compact_name = substr(replace(lower(var.name), "/[^a-z0-9]/", ""), 0, 16)
}

resource "azurerm_storage_account" "this" {
  count = var.create_storage ? 1 : 0

  name                            = "st${local.compact_name}${random_string.suffix.result}"
  resource_group_name             = azurerm_resource_group.this.name
  location                        = azurerm_resource_group.this.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  public_network_access           = "Disabled" # the only way in is the private endpoint
  allow_nested_items_to_be_public = false

  network_rules {
    default_action = "Deny"
    bypass         = ["None"]
  }
}

# The administrator password is generated and kept in Terraform state. For
# anything you keep, switch the server to Microsoft Entra-only authentication.
resource "random_password" "sql" {
  count = var.create_sql ? 1 : 0

  length  = 32
  special = true
}

resource "azurerm_mssql_server" "this" {
  count = var.create_sql ? 1 : 0

  name                          = "sql-${var.name}-${random_string.suffix.result}"
  resource_group_name           = azurerm_resource_group.this.name
  location                      = azurerm_resource_group.this.location
  version                       = "12.0"
  administrator_login           = var.sql_admin_login
  administrator_login_password  = random_password.sql[0].result
  minimum_tls_version           = "1.2"
  public_network_access_enabled = false
}

# One private endpoint and one private DNS zone per service. Add a row here to
# bring another service (Key Vault, ACR, Cosmos DB ...) inside the VNet.
locals {
  private_services = merge(
    var.create_storage ? {
      blob = {
        resource_id = azurerm_storage_account.this[0].id
        subresource = "blob"
        zone        = "privatelink.blob.core.windows.net"
      }
    } : {},
    var.create_sql ? {
      sql = {
        resource_id = azurerm_mssql_server.this[0].id
        subresource = "sqlServer"
        zone        = "privatelink.database.windows.net"
      }
    } : {},
  )
}

resource "azurerm_private_dns_zone" "this" {
  for_each = local.private_services

  name                = each.value.zone
  resource_group_name = azurerm_resource_group.this.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "this" {
  for_each = local.private_services

  name                 = "link-${each.key}"
  private_dns_zone_id  = azurerm_private_dns_zone.this[each.key].id
  virtual_network_id   = azurerm_virtual_network.this.id
  registration_enabled = false
}

resource "azurerm_private_endpoint" "this" {
  for_each = local.private_services

  name                = "pe-${each.key}"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  subnet_id           = azurerm_subnet.pe.id

  private_service_connection {
    name                           = "${each.key}-conn"
    private_connection_resource_id = each.value.resource_id
    subresource_names              = [each.value.subresource]
    is_manual_connection           = false
  }

  # registers the endpoint's A record in the private zone
  private_dns_zone_group {
    name                 = "zg-${each.key}"
    private_dns_zone_ids = [azurerm_private_dns_zone.this[each.key].id]
  }
}

# ------------------------------------------------------------------ guardrail
resource "azurerm_resource_group_policy_assignment" "no_public_ip" {
  count = var.assign_policies ? 1 : 0

  name                 = "deny-public-ip"
  display_name         = "Network interfaces should not have public IPs"
  resource_group_id    = azurerm_resource_group.this.id
  policy_definition_id = "/providers/Microsoft.Authorization/policyDefinitions/83a86a26-fd1f-447c-b59d-e51f44264114"
}

# ------------------------------------------------------------------ portal and API (optional)
# Entra cannot read the IP Group, but Terraform can feed it the same variable.
# Off by default, and report-only when first switched on: a mistake here can
# lock out the whole tenant. See "Lock the portal and API to the allowlist".
resource "azuread_named_location" "known_networks" {
  count = var.create_conditional_access ? 1 : 0

  display_name = "Perimeter known networks"

  ip {
    ip_ranges = var.allowlist
    trusted   = true
  }
}

resource "azuread_conditional_access_policy" "block_management" {
  count = var.create_conditional_access ? 1 : 0

  display_name = "Block Azure management outside known networks"
  state        = var.conditional_access_state

  conditions {
    client_app_types = ["all"]

    applications {
      included_applications = ["797f4846-ba00-4fd7-ba43-dac1f8f63013"] # Windows Azure Service Management API
    }

    users {
      included_users  = ["All"]
      excluded_groups = [var.emergency_access_group_id]
    }

    locations {
      included_locations = ["All"]
      excluded_locations = [azuread_named_location.known_networks[0].object_id]
    }
  }

  grant_controls {
    operator          = "OR"
    built_in_controls = ["block"]
  }

  lifecycle {
    precondition {
      condition     = var.emergency_access_group_id != null
      error_message = "Set emergency_access_group_id so your break-glass accounts are excluded from the block policy."
    }
  }
}
