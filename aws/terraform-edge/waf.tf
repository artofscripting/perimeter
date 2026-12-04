# §4 The WAF: a web ACL for CloudFront with three AWS managed rule groups and a
# rate limit. Everything in this file is in us-east-1.

locals {
  waf_block = var.waf_mode == "block"

  # Priority follows the order here. Add groups for your stack (SQL database,
  # Linux, PHP, Bot Control) as further entries.
  waf_managed_groups = [
    { name = "AWSCommon", group = "AWSManagedRulesCommonRuleSet", metric = "common" },
    { name = "AWSBadInputs", group = "AWSManagedRulesKnownBadInputsRuleSet", metric = "bad" },
    { name = "IPRep", group = "AWSManagedRulesAmazonIpReputationList", metric = "iprep" },
  ]
}

resource "aws_wafv2_web_acl" "edge" {
  provider = aws.us_east_1

  name        = "${var.name}-waf"
  description = "Managed rule groups and a rate limit in front of ${var.hostname}"
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  # A managed group decides for itself what to block. "none" lets that stand;
  # "count" overrides every block in the group to a count, which is the safe
  # way to start.
  dynamic "rule" {
    for_each = local.waf_managed_groups
    content {
      name     = rule.value.name
      priority = rule.key + 1

      override_action {
        dynamic "none" {
          for_each = local.waf_block ? [1] : []
          content {}
        }
        dynamic "count" {
          for_each = local.waf_block ? [] : [1]
          content {}
        }
      }

      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.value.group
        }
      }

      visibility_config {
        sampled_requests_enabled   = true
        cloudwatch_metrics_enabled = true
        metric_name                = rule.value.metric
      }
    }
  }

  # More than waf_rate_limit requests from one address in five minutes.
  rule {
    name     = "RateLimit"
    priority = length(local.waf_managed_groups) + 1

    action {
      dynamic "block" {
        for_each = local.waf_block ? [1] : []
        content {}
      }
      dynamic "count" {
        for_each = local.waf_block ? [] : [1]
        content {}
      }
    }

    statement {
      rate_based_statement {
        limit              = var.waf_rate_limit
        aggregate_key_type = "IP"
      }
    }

    visibility_config {
      sampled_requests_enabled   = true
      cloudwatch_metrics_enabled = true
      metric_name                = "rate"
    }
  }

  visibility_config {
    sampled_requests_enabled   = true
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name}-waf"
  }
}
