# Secure Ubuntu 24.04 LTS workload (section 7b of ../README.md): no public IP,
# no SSH key (Session Manager only), IMDSv2, encrypted disk, a hardened OS, and
# its system logs shipped to CloudWatch Logs through the VPC endpoints.

data "aws_ssm_parameter" "ubuntu_ami" {
  count = var.create_ubuntu ? 1 : 0

  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

locals {
  ship_ubuntu_logs = var.create_ubuntu && var.enable_logging
  ubuntu_log_group = "/perimeter/${var.name}/ubuntu"

  # Files the CloudWatch agent tails. auth.log carries SSH and sudo, ufw.log the
  # host firewall's drops.
  ubuntu_log_files = {
    "auth.log"                = "/var/log/auth.log"
    "syslog"                  = "/var/log/syslog"
    "kern.log"                = "/var/log/kern.log"
    "ufw.log"                 = "/var/log/ufw.log"
    "cloud-init-output.log"   = "/var/log/cloud-init-output.log"
    "unattended-upgrades.log" = "/var/log/unattended-upgrades/unattended-upgrades.log"
  }

  cloudwatch_agent_config = jsonencode({
    agent = { run_as_user = "root" } # auth.log is readable by root and adm only
    logs = {
      logs_collected = {
        files = {
          collect_list = [for stream, path in local.ubuntu_log_files : {
            file_path       = path
            log_group_name  = local.ubuntu_log_group
            log_stream_name = "{instance_id}/${stream}"
          }]
        }
      }
    }
  })

  # The agent package comes from the regional S3 bucket, reached through the
  # S3 gateway endpoint. No internet path is needed.
  cloudwatch_agent_install = [
    "curl -fsSL --retry 10 --retry-connrefused -o /tmp/amazon-cloudwatch-agent.deb https://amazoncloudwatch-agent-${var.region}.s3.${var.region}.amazonaws.com/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb",
    "dpkg -i -E /tmp/amazon-cloudwatch-agent.deb",
    "/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/etc/perimeter/cloudwatch-agent.json",
  ]

  ubuntu_cloud_config = {
    ssh_pwauth      = false
    disable_root    = true
    package_update  = false # no route to the Ubuntu mirrors: patch by rebuilding or through a private mirror
    package_upgrade = false
    # Built from lists, not heredocs, so a Windows checkout cannot add CRLFs.
    write_files = concat([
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
      ], local.ship_ubuntu_logs ? [{
        path    = "/etc/perimeter/cloudwatch-agent.json"
        content = local.cloudwatch_agent_config
    }] : [])
    runcmd = concat(
      [
        "sysctl --system",
        "systemctl try-restart ssh",
        "ufw default deny incoming",
        "ufw default allow outgoing",
        "ufw logging low",
      ],
      # The host firewall repeats the allowlist, so the instance is closed even
      # if someone attaches a looser security group to it.
      [for pair in setproduct([for e in var.allowlist : e.cidr], var.allowed_ports) : "ufw allow proto tcp from ${pair[0]} to any port ${pair[1]}"],
      ["ufw --force enable"],
      local.ship_ubuntu_logs ? local.cloudwatch_agent_install : [],
    )
  }
}

resource "aws_cloudwatch_log_group" "ubuntu" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name              = local.ubuntu_log_group
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "ubuntu_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ubuntu" {
  count = var.create_ubuntu ? 1 : 0

  name               = "${var.name}-ubuntu"
  assume_role_policy = data.aws_iam_policy_document.ubuntu_trust.json
}

# Session Manager instead of SSH keys: shell access is an IAM decision and is
# recorded in CloudTrail.
resource "aws_iam_role_policy_attachment" "ubuntu_ssm" {
  count = var.create_ubuntu ? 1 : 0

  role       = aws_iam_role.ubuntu[0].name
  policy_arn = "arn:${data.aws_partition.this.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Write to its own log group only. Not CloudWatchAgentServerPolicy, which
# allows every log group in the account.
data "aws_iam_policy_document" "ubuntu_logs" {
  count = local.ship_ubuntu_logs ? 1 : 0

  statement {
    actions   = ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"]
    resources = [aws_cloudwatch_log_group.ubuntu[0].arn, "${aws_cloudwatch_log_group.ubuntu[0].arn}:*"]
  }
  statement {
    actions   = ["logs:DescribeLogGroups"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "ubuntu_logs" {
  count = local.ship_ubuntu_logs ? 1 : 0

  name   = "${var.name}-ubuntu-logs"
  role   = aws_iam_role.ubuntu[0].id
  policy = data.aws_iam_policy_document.ubuntu_logs[0].json
}

resource "aws_iam_instance_profile" "ubuntu" {
  count = var.create_ubuntu ? 1 : 0

  name = "${var.name}-ubuntu"
  role = aws_iam_role.ubuntu[0].name
}

resource "aws_instance" "ubuntu" {
  count = var.create_ubuntu ? 1 : 0

  ami                         = data.aws_ssm_parameter.ubuntu_ami[0].value
  instance_type               = var.ubuntu_instance_type
  subnet_id                   = aws_subnet.app.id
  vpc_security_group_ids      = [aws_security_group.workload.id]
  associate_public_ip_address = false
  iam_instance_profile        = aws_iam_instance_profile.ubuntu[0].name
  user_data                   = "#cloud-config\n${yamlencode(local.ubuntu_cloud_config)}"
  user_data_replace_on_change = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 16
    encrypted             = true
    delete_on_termination = true
  }

  tags = { Name = "${var.name}-ubuntu" }

  # The agent needs its log group and permissions before it starts.
  depends_on = [aws_iam_role_policy.ubuntu_logs, aws_iam_role_policy_attachment.ubuntu_ssm, aws_vpc_endpoint.interface, aws_vpc_endpoint.gateway]
}
