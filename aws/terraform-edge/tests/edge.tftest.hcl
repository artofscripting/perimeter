# Mocked providers: these tests plan the module without credentials and
# without creating anything. The override_during setting needs Terraform 1.11.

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
  mock_data "aws_ec2_managed_prefix_list" {
    defaults = { id = "pl-0123456789abcdef0" }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
}

mock_provider "random" {}

# Values that are normally known only after apply, fixed here so a plan can
# compare them: the origin secret and the load balancer's security group.
override_resource {
  target          = random_password.origin_secret
  override_during = plan
  values          = { result = "test-only-origin-secret" }
}

override_resource {
  target          = aws_security_group.alb
  override_during = plan
  values          = { id = "sg-0edge0000000000a1" }
}

variables {
  app_vpc_id                 = "vpc-0aaa1111bbbb2222c"
  app_route_table_ids        = ["rtb-0aaa1111bbbb2222c"]
  app_security_group_id      = "sg-0aaa1111bbbb2222c"
  alb_certificate_arn        = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  cloudfront_certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/11111111-1111-1111-1111-111111111111"
}

run "alb_admits_cloudfront_only" {
  command = plan

  assert {
    condition     = aws_vpc_security_group_ingress_rule.alb_from_cloudfront.security_group_id == "sg-0edge0000000000a1" && aws_vpc_security_group_ingress_rule.alb_from_cloudfront.prefix_list_id == "pl-0123456789abcdef0" && data.aws_ec2_managed_prefix_list.cloudfront.name == "com.amazonaws.global.cloudfront.origin-facing"
    error_message = "The load balancer's ingress rule must use the CloudFront origin-facing prefix list."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.alb_from_cloudfront.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.alb_from_cloudfront.cidr_ipv6 == null && aws_vpc_security_group_ingress_rule.alb_from_cloudfront.referenced_security_group_id == null
    error_message = "The load balancer must not accept 0.0.0.0/0 or any other address range."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.alb_from_cloudfront.from_port == 443 && aws_vpc_security_group_ingress_rule.alb_from_cloudfront.to_port == 443 && aws_vpc_security_group_ingress_rule.alb_from_cloudfront.ip_protocol == "tcp"
    error_message = "CloudFront needs HTTPS and nothing else."
  }
  assert {
    condition     = aws_vpc_security_group_egress_rule.alb_to_app.cidr_ipv4 == "10.0.0.0/16" && aws_vpc_security_group_egress_rule.alb_to_app.from_port == 443 && aws_vpc_security_group_egress_rule.alb_to_app.to_port == 443
    error_message = "The load balancer may only send to the app port in the baseline VPC."
  }
  assert {
    condition     = !aws_lb.edge.internal && aws_lb.edge.load_balancer_type == "application" && aws_lb.edge.drop_invalid_header_fields
    error_message = "The web gateway is an internet-facing Application Load Balancer that drops invalid headers."
  }
}

run "listener_requires_the_secret_header" {
  command = plan

  assert {
    condition     = length(aws_lb_listener.https.default_action) == 1 && aws_lb_listener.https.default_action[0].type == "fixed-response" && aws_lb_listener.https.default_action[0].fixed_response[0].status_code == "403"
    error_message = "The listener's default action must be a fixed 403."
  }
  assert {
    condition     = length(aws_lb_listener.https.default_action[0].forward) == 0 && aws_lb_listener.https.default_action[0].target_group_arn == null
    error_message = "The default action must not forward to the app."
  }
  assert {
    condition     = length(aws_lb_listener_rule.from_cloudfront.action) == 1 && aws_lb_listener_rule.from_cloudfront.action[0].type == "forward"
    error_message = "The listener rule forwards, with no other action."
  }
  assert {
    condition     = length(aws_lb_listener_rule.from_cloudfront.condition) == 1 && one(aws_lb_listener_rule.from_cloudfront.condition).http_header[0].http_header_name == "X-Edge-Secret"
    error_message = "Forwarding must have exactly one condition: the X-Edge-Secret header."
  }
  assert {
    condition     = nonsensitive(one(aws_lb_listener_rule.from_cloudfront.condition).http_header[0].values == toset([random_password.origin_secret.result]))
    error_message = "The header must match the generated secret and nothing else."
  }
  assert {
    condition     = nonsensitive(one([for h in one(aws_cloudfront_distribution.edge.origin).custom_header : h.value if h.name == "X-Edge-Secret"]) == random_password.origin_secret.result)
    error_message = "CloudFront must send the same secret to the origin."
  }
  assert {
    condition     = random_password.origin_secret.length >= 32 && !random_password.origin_secret.special
    error_message = "The secret must be long, and free of the * and ? wildcards a listener rule interprets."
  }
  assert {
    condition     = aws_lb_listener.https.protocol == "HTTPS" && aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06"
    error_message = "The listener must be HTTPS with TLS 1.2 or newer."
  }
}

run "secret_is_not_exposed" {
  command = plan

  assert {
    condition     = issensitive(output.origin_secret)
    error_message = "The origin_secret output must be marked sensitive."
  }
  assert {
    condition     = output.origin_secret_header == "X-Edge-Secret"
    error_message = "The header name is public; only its value is secret."
  }
}

run "app_trusts_the_alb_only" {
  command = plan

  assert {
    condition     = aws_vpc_security_group_ingress_rule.app_from_alb.security_group_id == "sg-0aaa1111bbbb2222c" && aws_vpc_security_group_ingress_rule.app_from_alb.referenced_security_group_id == aws_security_group.alb.id
    error_message = "The rule added to the app's security group must name the load balancer's security group as its source."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.app_from_alb.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.app_from_alb.cidr_ipv6 == null && aws_vpc_security_group_ingress_rule.app_from_alb.prefix_list_id == null
    error_message = "The app must not be opened to an address range."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.app_from_alb.from_port == 443 && aws_vpc_security_group_ingress_rule.app_from_alb.to_port == 443
    error_message = "Only the app port is opened."
  }
  assert {
    condition     = aws_lb_target_group.app.target_type == "ip" && aws_lb_target_group.app.protocol == "HTTPS" && aws_lb_target_group_attachment.app["10.0.1.10"].availability_zone == "all"
    error_message = "Targets are private addresses in the peered VPC, reached over HTTPS."
  }
}

run "peering_routes_both_ways" {
  command = plan

  assert {
    condition     = aws_vpc.edge.cidr_block == "10.1.0.0/16" && aws_vpc_peering_connection.app.peer_vpc_id == "vpc-0aaa1111bbbb2222c"
    error_message = "The edge VPC is peered with the baseline VPC."
  }
  assert {
    condition     = aws_route.edge_to_app.destination_cidr_block == "10.0.0.0/16"
    error_message = "The edge needs a route to the baseline VPC."
  }
  assert {
    condition     = aws_route.app_to_edge["rtb-0aaa1111bbbb2222c"].destination_cidr_block == "10.1.0.0/16"
    error_message = "The baseline needs a route back, to the edge VPC's range and no wider."
  }
  assert {
    condition     = length(aws_subnet.public) == 2 && aws_subnet.public[0].availability_zone != aws_subnet.public[1].availability_zone && !aws_subnet.public[0].map_public_ip_on_launch
    error_message = "Two public subnets in two availability zones, with no automatic public addresses."
  }
}

run "waf_defaults" {
  command = plan

  assert {
    condition     = aws_wafv2_web_acl.edge.scope == "CLOUDFRONT" && length(aws_wafv2_web_acl.edge.default_action[0].allow) == 1
    error_message = "The web ACL must have CLOUDFRONT scope."
  }
  assert {
    condition = toset(flatten([for r in aws_wafv2_web_acl.edge.rule : [for s in r.statement : [for m in s.managed_rule_group_statement : m.name]]])) == toset([
      "AWSManagedRulesCommonRuleSet", "AWSManagedRulesKnownBadInputsRuleSet", "AWSManagedRulesAmazonIpReputationList",
    ])
    error_message = "The three AWS managed rule groups from the guide must be present."
  }
  assert {
    condition     = one([for r in aws_wafv2_web_acl.edge.rule : r.statement[0].rate_based_statement[0] if r.name == "RateLimit"]).limit == 2000 && one([for r in aws_wafv2_web_acl.edge.rule : r.statement[0].rate_based_statement[0] if r.name == "RateLimit"]).aggregate_key_type == "IP"
    error_message = "The rate rule must limit each IP address to 2000 requests."
  }
  assert {
    condition     = length(distinct([for r in aws_wafv2_web_acl.edge.rule : r.priority])) == 4
    error_message = "Four rules, each with its own priority."
  }
  # Count mode is the default, so a false positive cannot take the site down
  # on the first day.
  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.edge.rule : length(r.override_action[0].count) == 1 && length(r.override_action[0].none) == 0 if r.name != "RateLimit"]) && length(one([for r in aws_wafv2_web_acl.edge.rule : r.action[0] if r.name == "RateLimit"]).count) == 1
    error_message = "Rules start in count mode."
  }
  assert {
    condition     = one(aws_cloudfront_distribution.edge.viewer_certificate).minimum_protocol_version == "TLSv1.2_2021" && one(aws_cloudfront_distribution.edge.default_cache_behavior).viewer_protocol_policy == "redirect-to-https" && one(one(aws_cloudfront_distribution.edge.origin).custom_origin_config).origin_protocol_policy == "https-only"
    error_message = "CloudFront must use TLS 1.2 or newer to viewers and HTTPS to the origin."
  }
}

run "waf_block_mode" {
  command = plan
  variables {
    waf_mode       = "block"
    waf_rate_limit = 500
  }

  assert {
    condition     = alltrue([for r in aws_wafv2_web_acl.edge.rule : length(r.override_action[0].none) == 1 && length(r.override_action[0].count) == 0 if r.name != "RateLimit"])
    error_message = "In block mode the managed groups keep their own block actions."
  }
  assert {
    condition     = length(one([for r in aws_wafv2_web_acl.edge.rule : r.action[0] if r.name == "RateLimit"]).block) == 1 && length(one([for r in aws_wafv2_web_acl.edge.rule : r.action[0] if r.name == "RateLimit"]).count) == 0 && one([for r in aws_wafv2_web_acl.edge.rule : r.statement[0].rate_based_statement[0] if r.name == "RateLimit"]).limit == 500
    error_message = "In block mode the rate rule blocks at the configured limit."
  }
}

run "firewall_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_networkfirewall_firewall.edge) == 0 && length(aws_networkfirewall_firewall_policy.edge) == 0 && length(aws_networkfirewall_rule_group.egress_allow) == 0 && length(aws_networkfirewall_logging_configuration.edge) == 0
    error_message = "No Network Firewall resources unless create_network_firewall is true."
  }
  assert {
    condition     = length(aws_nat_gateway.edge) == 0 && length(aws_eip.nat) == 0 && length(aws_route_table.igw_ingress) == 0 && length(aws_route.igw_to_public) == 0 && length(aws_cloudwatch_log_group.firewall) == 0
    error_message = "No NAT gateway, inspection routing or firewall log groups either."
  }
  assert {
    condition     = aws_route.public_default.destination_cidr_block == "0.0.0.0/0" && aws_route.public_default.vpc_endpoint_id == null
    error_message = "Without the firewall the public subnets route straight to the internet gateway."
  }
  assert {
    condition     = output.network_firewall_arn == null && output.nat_gateway_id == null && output.firewall_log_group_names == null
    error_message = "Firewall outputs are null when it is off."
  }
}

run "firewall_on" {
  command = plan
  variables {
    create_network_firewall = true
    egress_allowed_domains  = ["api.example.com", ".example.net"]
  }

  assert {
    condition     = length(aws_networkfirewall_firewall.edge) == 1 && length(aws_networkfirewall_firewall_policy.edge) == 1 && length(aws_nat_gateway.edge) == 1 && length(aws_eip.nat) == 1
    error_message = "The flag must create the firewall, its policy and the NAT gateway."
  }
  assert {
    condition     = aws_networkfirewall_rule_group.egress_allow[0].type == "STATEFUL" && aws_networkfirewall_rule_group.egress_allow[0].rule_group[0].rules_source[0].rules_source_list[0].generated_rules_type == "ALLOWLIST" && aws_networkfirewall_rule_group.egress_allow[0].rule_group[0].rules_source[0].rules_source_list[0].targets == toset(["api.example.com", ".example.net"])
    error_message = "Egress is an allowlist of exactly the given domains."
  }
  assert {
    condition     = aws_networkfirewall_rule_group.egress_allow[0].rule_group[0].rules_source[0].rules_source_list[0].target_types == toset(["TLS_SNI", "HTTP_HOST"])
    error_message = "The allowlist must cover both TLS and plain HTTP."
  }
  assert {
    condition     = aws_networkfirewall_firewall_policy.edge[0].firewall_policy[0].stateless_default_actions == toset(["aws:forward_to_sfe"]) && aws_networkfirewall_firewall_policy.edge[0].firewall_policy[0].stateless_fragment_default_actions == toset(["aws:forward_to_sfe"])
    error_message = "All traffic must reach the stateful engine."
  }
  # Distributed inspection: the firewall subnet is the only one that still
  # routes to the internet gateway, and the gateway routes both public subnets
  # back through the firewall.
  assert {
    condition     = aws_route.public_default.gateway_id == null && aws_route.firewall_default[0].destination_cidr_block == "0.0.0.0/0" && toset(aws_route.igw_to_public[*].destination_cidr_block) == toset(["10.1.0.0/24", "10.1.1.0/24"]) && length(aws_route_table_association.igw_ingress) == 1
    error_message = "Traffic must be routed through the firewall in both directions."
  }
  assert {
    condition     = length(aws_cloudwatch_log_group.firewall) == 2 && alltrue([for g in aws_cloudwatch_log_group.firewall : g.retention_in_days == 30]) && aws_cloudwatch_log_group.firewall["alert"].name == "/perimeter/perimeter/edge/network-alert"
    error_message = "The firewall needs flow and alert log groups with 30-day retention."
  }
  assert {
    condition     = toset([for c in aws_networkfirewall_logging_configuration.edge[0].logging_configuration[0].log_destination_config : c.log_type]) == toset(["FLOW", "ALERT"])
    error_message = "Both FLOW and ALERT logs must be delivered."
  }
}

run "logging_defaults" {
  command = plan

  assert {
    condition     = aws_cloudwatch_log_group.waf[0].name == "aws-waf-logs-perimeter" && aws_cloudwatch_log_group.waf[0].retention_in_days == 30
    error_message = "WAF logs need a group named aws-waf-logs-* with 30-day retention."
  }
  assert {
    condition     = length(aws_wafv2_web_acl_logging_configuration.edge[0].redacted_fields) == 3
    error_message = "The authorization header, cookies and query string must be redacted from WAF logs."
  }
  assert {
    condition     = aws_cloudwatch_log_group.flow[0].retention_in_days == 30 && aws_flow_log.edge[0].traffic_type == "ALL" && aws_flow_log.edge[0].max_aggregation_interval == 60
    error_message = "The edge VPC flow log must cover accepted and rejected traffic and keep it 30 days."
  }
  assert {
    condition     = aws_lb.edge.access_logs[0].enabled && aws_lb.edge.access_logs[0].prefix == "alb"
    error_message = "Load balancer access logs must be on, under the alb/ prefix."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.alb_logs[0].block_public_acls && aws_s3_bucket_public_access_block.alb_logs[0].block_public_policy && aws_s3_bucket_public_access_block.alb_logs[0].ignore_public_acls && aws_s3_bucket_public_access_block.alb_logs[0].restrict_public_buckets && !aws_s3_bucket.alb_logs[0].force_destroy
    error_message = "The access log bucket must block all public access and not be force-destroyed."
  }
  assert {
    condition     = one(one(aws_s3_bucket_server_side_encryption_configuration.alb_logs[0].rule).apply_server_side_encryption_by_default).sse_algorithm == "AES256" && aws_s3_bucket_lifecycle_configuration.alb_logs[0].rule[0].expiration[0].days == 30
    error_message = "The access log bucket must use SSE-S3 and expire logs after 30 days."
  }
  # The delivery policy: one allow, for the log delivery service to put
  # objects under alb/AWSLogs/<account>/.
  assert {
    condition = [for s in data.aws_iam_policy_document.alb_logs_bucket[0].statement : {
      actions    = s.actions
      principals = flatten([for p in s.principals : tolist(p.identifiers)])
    } if s.effect != "Deny"] == [{ actions = toset(["s3:PutObject"]), principals = ["logdelivery.elasticloadbalancing.amazonaws.com"] }]
    error_message = "Only the load balancer log delivery service may write, and only s3:PutObject."
  }
}

run "logging_disabled" {
  command = plan
  variables {
    enable_logging          = false
    create_network_firewall = true
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.waf) == 0 && length(aws_wafv2_web_acl_logging_configuration.edge) == 0 && length(aws_flow_log.edge) == 0 && length(aws_s3_bucket.alb_logs) == 0 && length(aws_cloudwatch_log_group.firewall) == 0 && length(aws_networkfirewall_logging_configuration.edge) == 0
    error_message = "Disabling logging must remove every logging resource."
  }
  assert {
    condition     = length(aws_lb.edge.access_logs) == 0 && length(aws_networkfirewall_firewall.edge) == 1 && output.waf_log_group_name == null && output.alb_log_bucket_name == null
    error_message = "Disabling logging must leave the edge itself in place and return null outputs."
  }
}

run "retention_follows_the_variable" {
  command = plan
  variables {
    log_retention_days      = 90
    create_network_firewall = true
  }

  assert {
    condition     = aws_cloudwatch_log_group.waf[0].retention_in_days == 90 && aws_cloudwatch_log_group.flow[0].retention_in_days == 90 && alltrue([for g in aws_cloudwatch_log_group.firewall : g.retention_in_days == 90]) && aws_s3_bucket_lifecycle_configuration.alb_logs[0].rule[0].expiration[0].days == 90
    error_message = "Every edge log destination must follow log_retention_days."
  }
}

run "route53_alias_is_optional" {
  command = plan
  variables {
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
    hostname        = "shop.example.org"
  }

  assert {
    condition     = length(aws_route53_record.hostname) == 2 && aws_route53_record.hostname["A"].name == "shop.example.org" && contains(aws_cloudfront_distribution.edge.aliases, "shop.example.org")
    error_message = "With a zone, the hostname gets A and AAAA alias records and CloudFront answers for it."
  }
}

run "invalid_retention" {
  command = plan
  variables {
    log_retention_days = 31
  }
  expect_failures = [var.log_retention_days]
}

run "cloudfront_certificate_in_wrong_region" {
  command = plan
  variables {
    cloudfront_certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/11111111-1111-1111-1111-111111111111"
  }
  expect_failures = [var.cloudfront_certificate_arn]
}

run "invalid_waf_mode" {
  command = plan
  variables {
    waf_mode = "off"
  }
  expect_failures = [var.waf_mode]
}

run "overlapping_vpc_ranges" {
  command = plan
  variables {
    edge_vpc_cidr = "10.0.128.0/17"
  }
  expect_failures = [aws_vpc_peering_connection.app]
}

run "firewall_needs_an_allowlist" {
  command = plan
  variables {
    create_network_firewall = true
    egress_allowed_domains  = []
  }
  expect_failures = [aws_networkfirewall_rule_group.egress_allow]
}
