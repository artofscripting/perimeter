# Azure public edge: a hub VNet in front of the private baseline, with a web
# gateway, Front Door and an optional firewall. Mirrors sections 1 to 5 of
# ../public-edge.md, and builds on what ../terraform created.
#
#   main.tf       section 1 (hub VNet, peering), section 2 (Application Gateway
#                 and its WAF) and section 5 (lock the gateway to Front Door)
#   frontdoor.tf  section 3 (Front Door Premium and its WAF)
#   firewall.tf   section 4 (Azure Firewall Premium and the egress route)
#   logging.tf    "Enable edge logging"

locals {
  # The peering needs the baseline VNet's name; it is the last part of its ID.
  app_vnet_name = element(split("/", var.app_vnet_id), length(split("/", var.app_vnet_id)) - 1)

  # Front Door has one origin: the App Service over Private Link when its ID is
  # given, otherwise the Application Gateway.
  origin_is_private_link = var.origin_private_link_resource_id != null
  gateway_is_origin      = var.create_application_gateway && !local.origin_is_private_link

  # Two ranges overlap when they are equal once both are cut to the shorter
  # prefix. Peered VNets must not overlap.
  shorter_prefix = min(tonumber(split("/", var.edge_vnet_cidr)[1]), tonumber(split("/", var.app_vnet_cidr)[1]))
  vnets_overlap = (
    cidrhost("${split("/", var.edge_vnet_cidr)[0]}/${local.shorter_prefix}", 0) ==
    cidrhost("${split("/", var.app_vnet_cidr)[0]}/${local.shorter_prefix}", 0)
  )
}

# ------------------------------------------------------------------ §1 hub/edge VNet
# A separate VNet holds everything that faces the internet.
resource "azurerm_virtual_network" "edge" {
  name                = "vnet-edge"
  location            = var.location
  resource_group_name = var.resource_group_name
  address_space       = [var.edge_vnet_cidr]

  lifecycle {
    precondition {
      condition     = !local.vnets_overlap
      error_message = "edge_vnet_cidr overlaps app_vnet_cidr. Peered VNets need separate ranges."
    }
  }
}

# Both subnet names are fixed by Azure: the services refuse any other name.
resource "azurerm_subnet" "appgw" {
  name                 = "AppGatewaySubnet"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.edge.name
  address_prefixes     = [var.appgw_subnet_cidr]
}

resource "azurerm_subnet" "firewall" {
  name                 = "AzureFirewallSubnet"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.edge.name
  address_prefixes     = [var.firewall_subnet_cidr]
}

# Peering is one resource per direction; traffic flows only when both exist.
resource "azurerm_virtual_network_peering" "edge_to_app" {
  name                         = "edge-to-app"
  resource_group_name          = var.resource_group_name
  virtual_network_name         = azurerm_virtual_network.edge.name
  remote_virtual_network_id    = var.app_vnet_id
  allow_virtual_network_access = true
}

resource "azurerm_virtual_network_peering" "app_to_edge" {
  name                         = "app-to-edge"
  resource_group_name          = var.resource_group_name
  virtual_network_name         = local.app_vnet_name
  remote_virtual_network_id    = azurerm_virtual_network.edge.id
  allow_virtual_network_access = true
}

# ------------------------------------------------------------------ §2 web gateway
resource "azurerm_public_ip" "agw" {
  count = var.create_application_gateway ? 1 : 0

  name                = "pip-agw"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku                 = "Standard"
  allocation_method   = "Static"
}

# The regional WAF: the OWASP managed rule set, blocking rather than only
# logging. The custom rule is half of the section 5 lock.
resource "azurerm_web_application_firewall_policy" "agw" {
  count = var.create_application_gateway ? 1 : 0

  name                = "waf-agw"
  location            = var.location
  resource_group_name = var.resource_group_name

  policy_settings {
    enabled = true
    mode    = var.gateway_waf_mode
  }

  managed_rules {
    managed_rule_set {
      type    = "OWASP"
      version = "3.2"
    }
  }

  # §5, part 2. The AzureFrontDoor.Backend service tag covers every Front Door
  # customer, so also refuse any request that does not carry this profile's ID
  # in the X-Azure-FDID header. Front Door sets that header itself, overwriting
  # whatever the client sent.
  dynamic "custom_rules" {
    for_each = local.gateway_is_origin ? [1] : []

    content {
      name      = "RequireFrontDoorId"
      priority  = 5
      rule_type = "MatchRule"
      action    = "Block"

      match_conditions {
        match_variables {
          variable_name = "RequestHeaders"
          selector      = "X-Azure-FDID"
        }
        operator           = "Equal"
        negation_condition = true # block when the header does NOT equal the ID
        match_values       = [azurerm_cdn_frontdoor_profile.this.resource_guid]
      }
    }
  }
}

locals {
  # The backend is the private app: a private IP address, or a private FQDN.
  backend_is_ip = can(cidrhost("${var.backend_address}/32", 0))
}

resource "azurerm_application_gateway" "this" {
  count = var.create_application_gateway ? 1 : 0

  name                = "agw-${var.name}"
  location            = var.location
  resource_group_name = var.resource_group_name
  firewall_policy_id  = azurerm_web_application_firewall_policy.agw[0].id

  # WAF_v2 is the tier that carries the WAF; Standard_v2 has none.
  sku {
    name = "WAF_v2"
    tier = "WAF_v2"
  }

  autoscale_configuration {
    min_capacity = 1
    max_capacity = 2
  }

  # TLS 1.2 or newer only.
  ssl_policy {
    policy_type = "Predefined"
    policy_name = "AppGwSslPolicy20220101"
  }

  gateway_ip_configuration {
    name      = "gateway"
    subnet_id = azurerm_subnet.appgw.id
  }

  frontend_ip_configuration {
    name                 = "public"
    public_ip_address_id = azurerm_public_ip.agw[0].id
  }

  frontend_port {
    name = "https"
    port = 443
  }

  # The listener's certificate stays in Key Vault. The gateway reads it with
  # the user-assigned identity, so no PFX file or password touches Terraform.
  identity {
    type         = "UserAssigned"
    identity_ids = [var.gateway_identity_id]
  }

  ssl_certificate {
    name                = "listener"
    key_vault_secret_id = var.gateway_certificate_key_vault_secret_id
  }

  http_listener {
    name                           = "https"
    frontend_ip_configuration_name = "public"
    frontend_port_name             = "https"
    protocol                       = "Https"
    ssl_certificate_name           = "listener"
  }

  # The private app, reached over the peering. It has no public address.
  backend_address_pool {
    name         = "app"
    fqdns        = local.backend_is_ip ? null : [var.backend_address]
    ip_addresses = local.backend_is_ip ? [var.backend_address] : null
  }

  # HTTPS to the backend too. An FQDN backend is addressed by its own name; an
  # IP address has no name, so the public host name is sent instead.
  backend_http_settings {
    name                                = "https"
    protocol                            = "Https"
    port                                = 443
    cookie_based_affinity               = "Disabled"
    request_timeout                     = 30
    pick_host_name_from_backend_address = !local.backend_is_ip
    host_name                           = local.backend_is_ip ? var.hostname : null
  }

  request_routing_rule {
    name                       = "app"
    rule_type                  = "Basic"
    priority                   = 100
    http_listener_name         = "https"
    backend_address_pool_name  = "app"
    backend_http_settings_name = "https"
  }

  lifecycle {
    precondition {
      condition     = var.backend_address != null
      error_message = "Set backend_address to the app's private FQDN or IP, or set create_application_gateway = false."
    }
    precondition {
      condition     = var.gateway_certificate_key_vault_secret_id != null && var.gateway_identity_id != null
      error_message = "Set gateway_certificate_key_vault_secret_id and gateway_identity_id: the HTTPS listener needs a certificate and an identity allowed to read it."
    }
    precondition {
      condition     = !local.origin_is_private_link
      error_message = "With origin_private_link_resource_id set, Front Door does not use the gateway, so nothing would lock its public address to Front Door. Set create_application_gateway = false."
    }
  }

  # Build the section 5 NSG first, so the gateway's public address is never
  # open to the whole internet, not even while it is being created.
  depends_on = [azurerm_subnet_network_security_group_association.agw]
}

# In the baseline VNet, let the gateway subnet reach the app on 443 and nothing
# else. The baseline's deny-all-inbound rule already refuses every other source.
resource "azurerm_network_security_rule" "allow_appgw_https" {
  count = var.create_application_gateway ? 1 : 0

  name                        = "allow-appgw-https"
  priority                    = 130
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_address_prefix       = var.appgw_subnet_cidr
  source_port_range           = "*"
  destination_address_prefix  = "*"
  destination_port_range      = "443"
  resource_group_name         = var.resource_group_name
  network_security_group_name = var.app_nsg_name
}

# ------------------------------------------------------------------ §5 lock the gateway to Front Door
# Part 1: the gateway has a public IP, so an NSG on its subnet admits 443 only
# from Front Door's addresses. Application Gateway v2 also needs its management
# ports open to GatewayManager, and probes from AzureLoadBalancer. There are no
# outbound rules on purpose: the gateway needs outbound internet access for its
# own management traffic.
locals {
  gateway_nsg_rules = local.gateway_is_origin ? {
    allow-frontdoor-https = {
      priority = 100
      access   = "Allow"
      protocol = "Tcp"
      source   = "AzureFrontDoor.Backend"
      ports    = "443"
    }
    allow-gateway-manager = {
      priority = 110
      access   = "Allow"
      protocol = "Tcp"
      source   = "GatewayManager"
      ports    = "65200-65535"
    }
    allow-azure-lb = {
      priority = 120
      access   = "Allow"
      protocol = "*"
      source   = "AzureLoadBalancer"
      ports    = "*"
    }
    deny-all-inbound = {
      priority = 4096
      access   = "Deny"
      protocol = "*"
      source   = "*"
      ports    = "*"
    }
  } : {}
}

resource "azurerm_network_security_group" "agw" {
  count = local.gateway_is_origin ? 1 : 0

  name                = "nsg-agw"
  location            = var.location
  resource_group_name = var.resource_group_name
}

resource "azurerm_network_security_rule" "agw" {
  for_each = local.gateway_nsg_rules

  name                        = each.key
  priority                    = each.value.priority
  direction                   = "Inbound"
  access                      = each.value.access
  protocol                    = each.value.protocol
  source_address_prefix       = each.value.source
  source_port_range           = "*"
  destination_address_prefix  = "*"
  destination_port_range      = each.value.ports
  resource_group_name         = var.resource_group_name
  network_security_group_name = azurerm_network_security_group.agw[0].name
}

# Attach the NSG only once every rule exists, so the subnet never sits behind
# a half-built rule set.
resource "azurerm_subnet_network_security_group_association" "agw" {
  count = local.gateway_is_origin ? 1 : 0

  subnet_id                 = azurerm_subnet.appgw.id
  network_security_group_id = azurerm_network_security_group.agw[0].id

  depends_on = [azurerm_network_security_rule.agw]
}
