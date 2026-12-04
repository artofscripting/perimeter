# Secure Ubuntu 24.04 LTS workload (section 6b of ../README.md): no external
# IP, Shielded VM, OS Login instead of SSH keys, a hardened OS, and its system
# logs shipped to Cloud Logging by the Ops Agent over private paths only.

locals {
  # packages.cloud.google.com (the Ops Agent repository) is not served by the
  # restricted VIP, only by private.googleapis.com.
  private_vip  = "199.36.153.8/30"
  ubuntu_zone  = coalesce(var.ubuntu_zone, "${var.region}-a")
  ubuntu_count = var.create_ubuntu ? 1 : 0

  # Ops Agent: the built-in pipeline already sends /var/log/syslog as log
  # "syslog"; this adds the files rsyslog keeps out of it.
  ops_agent_config = yamlencode({
    logging = {
      receivers = {
        ubuntu_security = {
          type = "files"
          include_paths = [
            "/var/log/auth.log",
            "/var/log/kern.log",
            "/var/log/ufw.log",
            "/var/log/cloud-init-output.log",
            "/var/log/unattended-upgrades/unattended-upgrades.log",
          ]
        }
      }
      service = {
        pipelines = {
          ubuntu_security = { receivers = ["ubuntu_security"] }
        }
      }
    }
  })

  # Only the Google repository is consulted: the Ubuntu mirrors are unreachable
  # by design, so a plain apt-get update would fail.
  ops_agent_install = [
    "install -d -m 0755 /etc/apt/keyrings",
    "curl -fsSL --retry 10 --retry-connrefused -o /etc/apt/keyrings/google-cloud-ops-agent.asc https://packages.cloud.google.com/apt/doc/apt-key.gpg",
    ". /etc/os-release && echo \"deb [signed-by=/etc/apt/keyrings/google-cloud-ops-agent.asc] https://packages.cloud.google.com/apt google-cloud-ops-agent-$VERSION_CODENAME-all main\" > /etc/apt/sources.list.d/google-cloud-ops-agent.list",
    "apt-get update -o Dir::Etc::sourcelist=sources.list.d/google-cloud-ops-agent.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0",
    "DEBIAN_FRONTEND=noninteractive apt-get install -y google-cloud-ops-agent",
    "install -m 0644 /etc/perimeter/ops-agent.yaml /etc/google-cloud-ops-agent/config.yaml",
    "systemctl restart google-cloud-ops-agent",
  ]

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
      {
        path    = "/etc/perimeter/ops-agent.yaml"
        content = local.ops_agent_config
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
      # a looser VPC firewall rule is added later.
      [for pair in setproduct(var.allowlist, var.allowed_ports) : "ufw allow proto tcp from ${pair[0]} to any port ${pair[1]}"],
      ["ufw --force enable"],
      local.ops_agent_install,
    )
  }
}

# ------------------------------------------------------------------ private path to the agent repository
resource "google_compute_route" "private_apis" {
  count = local.ubuntu_count

  name             = "route-private-apis"
  network          = google_compute_network.this.id
  dest_range       = local.private_vip
  next_hop_gateway = "default-internet-gateway"
  priority         = 1000
}

resource "google_compute_firewall" "allow_egress_agent_repo" {
  count = local.ubuntu_count

  name               = "allow-egress-agent-repo"
  network            = google_compute_network.this.id
  direction          = "EGRESS"
  priority           = 1000
  destination_ranges = [local.private_vip]
  target_tags        = [var.workload_tag]

  allow {
    protocol = "tcp"
    ports    = ["443"]
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# Only this one name goes to the private VIP; every other Google API keeps
# using the restricted VIP.
resource "google_dns_managed_zone" "agent_repo" {
  count = local.ubuntu_count

  name        = "zone-packages-cloud-google"
  dns_name    = "packages.cloud.google.com."
  description = "Ops Agent repository through private.googleapis.com"
  visibility  = "private"

  private_visibility_config {
    networks {
      network_url = google_compute_network.this.id
    }
  }
}

resource "google_dns_record_set" "agent_repo" {
  count = local.ubuntu_count

  managed_zone = google_dns_managed_zone.agent_repo[0].name
  name         = "packages.cloud.google.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]
}

# ------------------------------------------------------------------ identity
# A dedicated service account that can only write logs and metrics. Never the
# Compute Engine default account, which has Editor on many projects.
resource "google_service_account" "ubuntu" {
  count = local.ubuntu_count

  project      = var.project_id
  account_id   = "${var.name}-ubuntu"
  display_name = "Secure Ubuntu VM (logs and metrics only)"
}

resource "google_project_iam_member" "ubuntu" {
  for_each = var.create_ubuntu ? toset(["roles/logging.logWriter", "roles/monitoring.metricWriter"]) : toset([])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.ubuntu[0].email}"
}

# ------------------------------------------------------------------ the VM
resource "google_compute_instance" "ubuntu" {
  count = local.ubuntu_count

  name         = "vm-${var.name}-ubuntu"
  zone         = local.ubuntu_zone
  machine_type = var.ubuntu_machine_type
  tags         = [var.workload_tag] # the allowlist and egress rules apply to it

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 20
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.app.id
    # no access_config block: no external IP
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = {
    enable-oslogin         = "TRUE" # IAM decides who can log in; no SSH keys in metadata
    block-project-ssh-keys = "TRUE"
    serial-port-enable     = "FALSE"
    user-data              = "#cloud-config\n${yamlencode(local.ubuntu_cloud_config)}"
  }

  service_account {
    email  = google_service_account.ubuntu[0].email
    scopes = ["cloud-platform"] # the account's two roles are the real limit
  }

  depends_on = [
    google_project_iam_member.ubuntu,
    google_dns_record_set.agent_repo,
    google_dns_record_set.googleapis_wildcard,
    google_compute_firewall.allow_egress_agent_repo,
    google_compute_firewall.allow_egress_google_apis,
    google_compute_route.private_apis,
    google_compute_route.restricted_apis,
  ]
}
