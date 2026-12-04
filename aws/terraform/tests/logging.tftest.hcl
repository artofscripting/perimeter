mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
}

run "secure_ubuntu" {
  command = plan

  assert {
    condition     = !aws_instance.ubuntu[0].associate_public_ip_address && aws_instance.ubuntu[0].metadata_options[0].http_tokens == "required" && aws_instance.ubuntu[0].root_block_device[0].encrypted
    error_message = "The Ubuntu instance needs no public address, IMDSv2 only and an encrypted disk."
  }
  assert {
    condition     = aws_cloudwatch_log_group.ubuntu[0].name == "/perimeter/perimeter/ubuntu" && aws_cloudwatch_log_group.ubuntu[0].retention_in_days == 30
    error_message = "Ubuntu logs need their own log group with retention."
  }
  assert {
    condition     = strcontains(aws_instance.ubuntu[0].user_data, "PasswordAuthentication no") && strcontains(aws_instance.ubuntu[0].user_data, "ufw allow proto tcp from 198.51.100.7/32 to any port 22") && strcontains(aws_instance.ubuntu[0].user_data, "amazon-cloudwatch-agent-ctl")
    error_message = "cloud-init must harden SSH, repeat the allowlist in ufw and start the CloudWatch agent."
  }
  assert {
    condition     = strcontains(aws_instance.ubuntu[0].user_data, "/var/log/auth.log") && strcontains(aws_instance.ubuntu[0].user_data, "/perimeter/perimeter/ubuntu")
    error_message = "The agent must ship auth.log to the Ubuntu log group."
  }
  assert {
    condition     = !strcontains(aws_instance.ubuntu[0].user_data, "\r")
    error_message = "cloud-init files must use LF line endings."
  }
}

run "single_known_network" {
  command = plan
  variables {
    allowlist = [{ cidr = "203.0.113.0/25", description = "Only office" }]
  }
  assert {
    condition     = length(aws_ec2_managed_prefix_list.allowlist.entry) == 1 && !strcontains(aws_instance.ubuntu[0].user_data, "198.51.100.7/32")
    error_message = "One known network must be enough, and removed entries must leave the host firewall too."
  }
}

run "ubuntu_disabled" {
  command = plan
  variables {
    create_ubuntu = false
  }
  assert {
    condition     = length(aws_instance.ubuntu) == 0 && length(aws_cloudwatch_log_group.ubuntu) == 0 && output.ubuntu_instance_id == null
    error_message = "create_ubuntu = false must remove the instance and its log group."
  }
}

run "logging_defaults" {
  command = plan

  assert {
    condition     = aws_flow_log.this[0].traffic_type == "ALL" && aws_flow_log.this[0].max_aggregation_interval == 60
    error_message = "Flow logging must cover accepted and rejected traffic with one-minute aggregation."
  }
  assert {
    condition     = aws_cloudwatch_log_group.flow[0].retention_in_days == 30
    error_message = "Flow logs must have explicit retention."
  }
  assert {
    condition     = anytrue([for statement in data.aws_iam_policy_document.flow_delivery[0].statement : contains(statement.actions, "logs:CreateLogGroup") && contains(statement.actions, "logs:PutLogEvents")])
    error_message = "The delivery role needs permission to create the destination and write events."
  }
  assert {
    condition     = aws_cloudtrail.this[0].is_multi_region_trail && aws_cloudtrail.this[0].enable_logging && aws_cloudtrail.this[0].enable_log_file_validation
    error_message = "CloudTrail must be active, multi-region and validate its log files."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.audit[0].block_public_policy && !aws_s3_bucket.audit[0].force_destroy
    error_message = "The audit archive must block public access and protect retained evidence from forced deletion."
  }
}

run "logging_disabled" {
  command = plan
  variables {
    enable_logging = false
  }
  assert {
    condition     = length(aws_flow_log.this) == 0 && length(aws_cloudtrail.this) == 0 && length(aws_s3_bucket.audit) == 0 && output.audit_bucket_name == null && length(aws_cloudwatch_log_group.ubuntu) == 0 && length(aws_instance.ubuntu) == 1
    error_message = "Disabling logging must remove only logging resources and return null outputs."
  }
}

run "invalid_retention" {
  command = plan
  variables {
    log_retention_days = 31
  }
  expect_failures = [var.log_retention_days]
}
