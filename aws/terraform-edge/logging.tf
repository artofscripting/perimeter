# "Enable edge logging" in ../public-edge.md: WAF requests, edge VPC flows,
# load balancer access logs and, when the firewall exists, its flow and alert
# logs. The baseline keeps its own flow log and CloudTrail trail.
#
# CloudFront standard logging (v2) is not set up here. Turn it on under
# CloudFront > Distribution > Logging, as the guide describes.

locals {
  log_firewall = var.create_network_firewall && var.enable_logging
}

# ------------------------------------------------------------------ WAF logs
# The name has to start with aws-waf-logs-, and the group has to be in
# us-east-1 because the web ACL is.
resource "aws_cloudwatch_log_group" "waf" {
  provider = aws.us_east_1
  count    = var.enable_logging ? 1 : 0

  name              = "aws-waf-logs-${var.name}"
  retention_in_days = var.log_retention_days
}

# Let the log delivery service write to that one group, for this account only.
data "aws_iam_policy_document" "waf_log_delivery" {
  count = var.enable_logging ? 1 : 0

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.waf[0].arn}:*"]
    principals {
      type        = "Service"
      identifiers = ["delivery.logs.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.this.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.this.partition}:logs:us-east-1:${data.aws_caller_identity.this.account_id}:*"]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "waf" {
  provider = aws.us_east_1
  count    = var.enable_logging ? 1 : 0

  policy_name     = "${var.name}-waf-log-delivery"
  policy_document = data.aws_iam_policy_document.waf_log_delivery[0].json
}

# Credentials stay out of the logs. This does not redact sampled requests in
# the WAF console: see the note in the guide.
resource "aws_wafv2_web_acl_logging_configuration" "edge" {
  provider = aws.us_east_1
  count    = var.enable_logging ? 1 : 0

  resource_arn            = aws_wafv2_web_acl.edge.arn
  log_destination_configs = [aws_cloudwatch_log_group.waf[0].arn]

  redacted_fields {
    single_header {
      name = "authorization"
    }
  }
  redacted_fields {
    single_header {
      name = "cookie"
    }
  }
  redacted_fields {
    query_string {}
  }

  depends_on = [aws_cloudwatch_log_resource_policy.waf]
}

# ------------------------------------------------------------------ edge VPC flow log
# The edge has its own group and delivery role instead of borrowing the
# baseline's, so destroying the edge leaves the baseline's logging alone.
resource "aws_cloudwatch_log_group" "flow" {
  count = var.enable_logging ? 1 : 0

  name              = "/perimeter/${var.name}/edge/vpc-flow"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "flow_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["vpc-flow-logs.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.this.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.this.partition}:ec2:${var.region}:${data.aws_caller_identity.this.account_id}:vpc-flow-log/*"]
    }
  }
}

resource "aws_iam_role" "flow" {
  count = var.enable_logging ? 1 : 0

  name               = "${var.name}-edge-flow-logs"
  assume_role_policy = data.aws_iam_policy_document.flow_trust.json
}

data "aws_iam_policy_document" "flow_delivery" {
  count = var.enable_logging ? 1 : 0

  statement {
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"]
    resources = [aws_cloudwatch_log_group.flow[0].arn, "${aws_cloudwatch_log_group.flow[0].arn}:*"]
  }
  statement {
    actions   = ["logs:DescribeLogGroups"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "flow" {
  count = var.enable_logging ? 1 : 0

  name   = "${var.name}-edge-flow-delivery"
  role   = aws_iam_role.flow[0].id
  policy = data.aws_iam_policy_document.flow_delivery[0].json
}

resource "aws_flow_log" "edge" {
  count = var.enable_logging ? 1 : 0

  vpc_id                   = aws_vpc.edge.id
  traffic_type             = "ALL"
  log_destination_type     = "cloud-watch-logs"
  log_destination          = aws_cloudwatch_log_group.flow[0].arn
  iam_role_arn             = aws_iam_role.flow[0].arn
  max_aggregation_interval = 60

  depends_on = [aws_iam_role_policy.flow]
}

# ------------------------------------------------------------------ load balancer access logs
# A bucket of its own, in the load balancer's region. Not the baseline's audit
# bucket: that one's policy admits CloudTrail only.
resource "aws_s3_bucket" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket_prefix = "${var.name}-edge-alb-"
  force_destroy = false # do not silently destroy retained request logs
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket                  = aws_s3_bucket.alb_logs[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# SSE-S3. Load balancer access logs cannot be delivered to a bucket that uses
# a KMS key.
resource "aws_s3_bucket_server_side_encryption_configuration" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  rule {
    id     = "expire-alb-logs"
    status = "Enabled"
    filter {
      prefix = ""
    }
    expiration {
      days = var.log_retention_days
    }
  }
}

# The load balancer delivery policy: the log delivery service may write
# objects under alb/AWSLogs/<account>/ and do nothing else.
data "aws_iam_policy_document" "alb_logs_bucket" {
  count = var.enable_logging ? 1 : 0

  statement {
    sid       = "AlbLogDelivery"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.alb_logs[0].arn}/alb/AWSLogs/${data.aws_caller_identity.this.account_id}/*"]
    principals {
      type        = "Service"
      identifiers = ["logdelivery.elasticloadbalancing.amazonaws.com"]
    }
  }
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.alb_logs[0].arn, "${aws_s3_bucket.alb_logs[0].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
    condition {
      test     = "Bool"
      variable = "aws:PrincipalIsAWSService"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "alb_logs" {
  count = var.enable_logging ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  policy = data.aws_iam_policy_document.alb_logs_bucket[0].json

  depends_on = [aws_s3_bucket_public_access_block.alb_logs]
}

# ------------------------------------------------------------------ Network Firewall logs
# FLOW records every connection the firewall saw, ALERT the ones a rule
# dropped or flagged. Only when the firewall is deployed.
resource "aws_cloudwatch_log_group" "firewall" {
  for_each = local.log_firewall ? toset(["flow", "alert"]) : toset([])

  name              = "/perimeter/${var.name}/edge/network-${each.value}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "firewall_log_delivery" {
  count = local.log_firewall ? 1 : 0

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [for g in aws_cloudwatch_log_group.firewall : "${g.arn}:*"]
    principals {
      type        = "Service"
      identifiers = ["delivery.logs.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.this.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.this.partition}:logs:${var.region}:${data.aws_caller_identity.this.account_id}:*"]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "firewall" {
  count = local.log_firewall ? 1 : 0

  policy_name     = "${var.name}-edge-firewall-log-delivery"
  policy_document = data.aws_iam_policy_document.firewall_log_delivery[0].json
}

resource "aws_networkfirewall_logging_configuration" "edge" {
  count = local.log_firewall ? 1 : 0

  firewall_arn = aws_networkfirewall_firewall.edge[0].arn

  logging_configuration {
    log_destination_config {
      log_type             = "FLOW"
      log_destination_type = "CloudWatchLogs"
      log_destination = {
        logGroup = aws_cloudwatch_log_group.firewall["flow"].name
      }
    }
    log_destination_config {
      log_type             = "ALERT"
      log_destination_type = "CloudWatchLogs"
      log_destination = {
        logGroup = aws_cloudwatch_log_group.firewall["alert"].name
      }
    }
  }

  depends_on = [aws_cloudwatch_log_resource_policy.firewall]
}
