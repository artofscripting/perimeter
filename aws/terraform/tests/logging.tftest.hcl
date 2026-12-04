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
    condition     = length(aws_flow_log.this) == 0 && length(aws_cloudtrail.this) == 0 && length(aws_s3_bucket.audit) == 0 && output.audit_bucket_name == null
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
