# Secure Ubuntu 24.04 LTS workload (section 6b of ../README.md): no public IP,
# Trusted Launch, key-only SSH, a hardened OS, and its syslog shipped to the Log
# Analytics workspace by the Azure Monitor Agent through Private Link.

locals {
  ship_ubuntu_logs = var.create_ubuntu && var.enable_logging

  ubuntu_cloud_config = {
    ssh_pwauth      = false
    disable_root    = true
    package_update  = false # no route to the Ubuntu mirrors: patch by rebuilding or through a private mirror
    package_upgrade = false
    # Built from lists, not heredocs, so a Windows checkout cannot add CRLFs.
    write_files = [
      {
        path        = "/etc/ssh/sshd_config.d/60-perimeter.conf"
        permissions = "0600"
        content = join("\n", [
          "PasswordAuthentication no",
          "KbdInteractiveAuthentication no",
          "PermitRootLogin no",
          "PermitEmptyPasswords no",
          "X11Forwarding no",
          "AllowAgentForwarding no",
          "AllowTcpForwarding no",
          "MaxAuthTries 3",
          "LoginGraceTime 30",
          "ClientAliveInterval 300",
          "ClientAliveCountMax 2",
          "",
        ])
      },
      {
        path = "/etc/sysctl.d/60-perimeter.conf"
        content = join("\n", [
          "net.ipv4.conf.all.rp_filter = 1",
          "net.ipv4.conf.default.rp_filter = 1",
          "net.ipv4.conf.all.accept_redirects = 0",
          "net.ipv4.conf.default.accept_redirects = 0",
          "net.ipv6.conf.all.accept_redirects = 0",
          "net.ipv4.conf.all.send_redirects = 0",
          "net.ipv4.conf.all.accept_source_route = 0",
          "net.ipv6.conf.all.accept_source_route = 0",
          "net.ipv4.conf.all.log_martians = 1",
          "net.ipv4.tcp_syncookies = 1",
          "kernel.kptr_restrict = 2",
          "kernel.dmesg_restrict = 1",
          "kernel.yama.ptrace_scope = 1",
          "kernel.unprivileged_bpf_disabled = 1",
          "fs.suid_dumpable = 0",
          "fs.protected_hardlinks = 1",
          "fs.protected_symlinks = 1",
          "",
        ])
      },
    ]
    runcmd = concat(
      [
        "sysctl --system",
        "systemctl try-restart ssh",
        "ufw default deny incoming",
        "ufw default allow outgoing",
        "ufw logging low",
      ],
      # The host firewall repeats the allowlist, so the VM stays closed even if
      # someone loosens the NSG later.
      [for pair in setproduct(var.allowlist, var.allowed_ports) : "ufw allow proto tcp from ${pair[0]} to any port ${pair[1]}"],
      ["ufw --force enable"],
    )
  }
}

resource "azurerm_network_interface" "ubuntu" {
  count = var.create_ubuntu ? 1 : 0

  name                = "nic-${var.name}-ubuntu"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name

  ip_configuration {
    name                          = "internal"
    subnet_id                     = azurerm_subnet.app.id
    private_ip_address_allocation = "Dynamic"
    # no public_ip_address_id: the VM has no public address
  }
}

resource "azurerm_linux_virtual_machine" "ubuntu" {
  count = var.create_ubuntu ? 1 : 0

  name                            = "vm-${var.name}-ubuntu"
  location                        = azurerm_resource_group.this.location
  resource_group_name             = azurerm_resource_group.this.name
  size                            = var.ubuntu_vm_size
  network_interface_ids           = [azurerm_network_interface.ubuntu[0].id]
  admin_username                  = var.ubuntu_admin_username
  disable_password_authentication = true
  secure_boot_enabled             = true # Trusted Launch
  vtpm_enabled                    = true
  custom_data                     = base64encode("#cloud-config\n${yamlencode(local.ubuntu_cloud_config)}")

  admin_ssh_key {
    username   = var.ubuntu_admin_username
    public_key = coalesce(var.ubuntu_admin_ssh_public_key, "unset")
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "StandardSSD_LRS"
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  identity {
    type = "SystemAssigned" # the Azure Monitor Agent authenticates with it
  }

  lifecycle {
    precondition {
      condition     = var.ubuntu_admin_ssh_public_key != null
      error_message = "Set ubuntu_admin_ssh_public_key (your SSH public key), or set create_ubuntu = false."
    }
  }
}

# ------------------------------------------------------------------ log shipping
# The agent fetches its configuration from a data collection endpoint. With the
# workspace in PrivateOnly mode, that endpoint must be in the Private Link scope
# too, or the agent never learns what to collect.
resource "azurerm_monitor_data_collection_endpoint" "this" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                          = "dce-${var.name}"
  location                      = azurerm_resource_group.this.location
  resource_group_name           = azurerm_resource_group.this.name
  kind                          = "Linux"
  public_network_access_enabled = false
}

resource "azurerm_monitor_private_link_scoped_service" "endpoint" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                = "data-collection-endpoint"
  resource_group_name = azurerm_resource_group.this.name
  scope_name          = azurerm_monitor_private_link_scope.this[0].name
  linked_resource_id  = azurerm_monitor_data_collection_endpoint.this[0].id
}

resource "azurerm_monitor_data_collection_rule" "ubuntu_syslog" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                        = "dcr-${var.name}-ubuntu-syslog"
  location                    = azurerm_resource_group.this.location
  resource_group_name         = azurerm_resource_group.this.name
  kind                        = "Linux"
  data_collection_endpoint_id = azurerm_monitor_data_collection_endpoint.this[0].id

  destinations {
    log_analytics {
      name                  = "workspace"
      workspace_resource_id = azurerm_log_analytics_workspace.this[0].id
    }
  }

  data_flow {
    streams      = ["Microsoft-Syslog"]
    destinations = ["workspace"]
  }

  data_sources {
    syslog {
      name = "ubuntu-syslog"
      # auth and authpriv carry SSH and sudo; kern carries the ufw drops.
      facility_names = ["auth", "authpriv", "cron", "daemon", "kern", "syslog", "user"]
      log_levels     = ["Info", "Notice", "Warning", "Error", "Critical", "Alert", "Emergency"]
      streams        = ["Microsoft-Syslog"]
    }
  }
}

resource "azurerm_monitor_data_collection_rule_association" "ubuntu_syslog" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                    = "dcra-ubuntu-syslog"
  target_resource_id      = azurerm_linux_virtual_machine.ubuntu[0].id
  data_collection_rule_id = azurerm_monitor_data_collection_rule.ubuntu_syslog[0].id
}

# The name is fixed by Azure: it marks where the agent fetches configuration.
resource "azurerm_monitor_data_collection_rule_association" "ubuntu_endpoint" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                        = "configurationAccessEndpoint"
  target_resource_id          = azurerm_linux_virtual_machine.ubuntu[0].id
  data_collection_endpoint_id = azurerm_monitor_data_collection_endpoint.this[0].id
}

# Extensions are delivered by the Azure host, so installing the agent needs no
# internet path.
resource "azurerm_virtual_machine_extension" "monitor_agent" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name                       = "AzureMonitorLinuxAgent"
  virtual_machine_id         = azurerm_linux_virtual_machine.ubuntu[0].id
  publisher                  = "Microsoft.Azure.Monitor"
  type                       = "AzureMonitorLinuxAgent"
  type_handler_version       = "1.0"
  auto_upgrade_minor_version = true
  automatic_upgrade_enabled  = true

  depends_on = [
    azurerm_monitor_data_collection_rule_association.ubuntu_syslog,
    azurerm_monitor_data_collection_rule_association.ubuntu_endpoint,
    azurerm_private_endpoint.monitor,
  ]
}
