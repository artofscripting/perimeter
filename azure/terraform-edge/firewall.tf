# ------------------------------------------------------------------ §4 firewall (optional)
# Azure Firewall Premium takes its rules from a firewall policy: the FQDN
# allowlist, threat intelligence and intrusion prevention (IDPS) live there.
# Off by default because of its fixed hourly charge; see "What it costs".
resource "azurerm_firewall_policy" "this" {
  count = var.create_firewall ? 1 : 0

  name                     = "fwpol-edge"
  location                 = var.location
  resource_group_name      = var.resource_group_name
  sku                      = "Premium"
  threat_intelligence_mode = "Deny" # drop traffic to and from known-bad addresses

  intrusion_detection {
    mode = "Deny" # block on a signature match, not only alert
  }
}

# Egress is allowed only to the approved FQDNs, and only from the baseline
# VNet. Anything the policy does not allow is denied.
resource "azurerm_firewall_policy_rule_collection_group" "egress" {
  count = var.create_firewall ? 1 : 0

  name               = "egress"
  firewall_policy_id = azurerm_firewall_policy.this[0].id
  priority           = 200

  application_rule_collection {
    name     = "egress-allow"
    priority = 200
    action   = "Allow"

    rule {
      name              = "approved"
      source_addresses  = [var.app_vnet_cidr]
      destination_fqdns = var.firewall_allowed_fqdns

      protocols {
        type = "Https"
        port = 443
      }
    }
  }
}

resource "azurerm_public_ip" "firewall" {
  count = var.create_firewall ? 1 : 0

  name                = "pip-fw"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku                 = "Standard"
  allocation_method   = "Static"
}

resource "azurerm_firewall" "this" {
  count = var.create_firewall ? 1 : 0

  name                = "fw-edge"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku_name            = "AZFW_VNet"
  sku_tier            = "Premium"
  firewall_policy_id  = azurerm_firewall_policy.this[0].id

  ip_configuration {
    name                 = "fwconfig"
    subnet_id            = azurerm_subnet.firewall.id
    public_ip_address_id = azurerm_public_ip.firewall[0].id
  }
}

# Send the app subnet's internet-bound traffic through the firewall. Gateway
# route propagation stays on: if the baseline is reached over a VPN or
# ExpressRoute, those more specific routes still win.
resource "azurerm_route_table" "app_egress" {
  count = var.create_firewall ? 1 : 0

  name                          = "rt-app-egress"
  location                      = var.location
  resource_group_name           = var.resource_group_name
  bgp_route_propagation_enabled = true
}

resource "azurerm_route" "default_to_firewall" {
  count = var.create_firewall ? 1 : 0

  name                   = "default-to-firewall"
  resource_group_name    = var.resource_group_name
  route_table_name       = azurerm_route_table.app_egress[0].name
  address_prefix         = "0.0.0.0/0"
  next_hop_type          = "VirtualAppliance"
  next_hop_in_ip_address = azurerm_firewall.this[0].ip_configuration[0].private_ip_address
}

# Attach the table only once the rules are in the policy, so the app's egress
# is never pointed at a firewall that has nothing to go by yet.
resource "azurerm_subnet_route_table_association" "app" {
  count = var.create_firewall ? 1 : 0

  subnet_id      = var.app_subnet_id
  route_table_id = azurerm_route_table.app_egress[0].id

  depends_on = [azurerm_route.default_to_firewall, azurerm_firewall_policy_rule_collection_group.egress]
}
