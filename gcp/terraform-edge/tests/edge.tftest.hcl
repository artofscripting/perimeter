mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
}

# A mocked plan leaves computed values such as ids unknown. These give each
# resource that another one points at a known id, so the assertions can check
# that the references lead where they should.
override_resource {
  target          = google_service_account.app
  override_during = plan
  values = {
    email = "sa-perimeter-app@perimeter-prod.iam.gserviceaccount.com"
  }
}

override_resource {
  target          = google_compute_security_policy.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/securityPolicies/armor-app"
  }
}

override_resource {
  target          = google_compute_region_network_endpoint_group.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/regions/us-central1/networkEndpointGroups/neg-app"
  }
}

override_resource {
  target          = google_compute_backend_service.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/backendServices/bes-app"
  }
}

override_resource {
  target          = google_compute_managed_ssl_certificate.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/sslCertificates/cert-app"
  }
}

override_resource {
  target          = google_compute_ssl_policy.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/sslPolicies/tls-app"
  }
}

override_resource {
  target          = google_compute_url_map.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/urlMaps/um-app"
  }
}

override_resource {
  target          = google_compute_url_map.redirect
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/urlMaps/um-app-redirect"
  }
}

override_resource {
  target          = google_compute_target_https_proxy.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/targetHttpsProxies/hp-app"
  }
}

override_resource {
  target          = google_compute_target_http_proxy.redirect
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/targetHttpProxies/hp-app-redirect"
  }
}

override_resource {
  target          = google_compute_global_address.app
  override_during = plan
  values = {
    id = "projects/perimeter-prod/global/addresses/ip-app"
  }
}

run "private_backend" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.app.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
    error_message = "Cloud Run must accept traffic from the load balancer and the VPC only."
  }
  assert {
    condition     = google_cloud_run_v2_service.app.template[0].vpc_access[0].egress == "ALL_TRAFFIC" && google_cloud_run_v2_service.app.template[0].vpc_access[0].connector == null
    error_message = "All of the app's outbound traffic must leave through the VPC, by Direct VPC egress."
  }
  assert {
    condition     = google_cloud_run_v2_service.app.template[0].vpc_access[0].network_interfaces[0].network == "net-perimeter" && google_cloud_run_v2_service.app.template[0].vpc_access[0].network_interfaces[0].subnetwork == "snet-app" && google_cloud_run_v2_service.app.template[0].vpc_access[0].network_interfaces[0].tags == tolist(["perimeter"])
    error_message = "Cloud Run must sit on the baseline network and subnet and carry the workload tag."
  }
  assert {
    condition     = google_cloud_run_v2_service.app.invoker_iam_disabled == true && length(google_cloud_run_v2_service_iam_member.iap_invoker) == 0
    error_message = "A public app has the invoker IAM check off, and nobody is granted run.invoker."
  }
  assert {
    condition     = google_compute_backend_service.app.iap[0].enabled == false && length(google_iap_web_backend_service_iam_member.users) == 0 && output.iap_enabled == false
    error_message = "Identity-Aware Proxy must stay off until enable_iap is set."
  }
  assert {
    condition     = google_cloud_run_v2_service.app.template[0].service_account == google_service_account.app.email
    error_message = "The app must run as its own service account, not the Compute Engine default one."
  }
}

run "web_gateway" {
  command = plan

  assert {
    condition     = google_compute_global_forwarding_rule.app.load_balancing_scheme == "EXTERNAL_MANAGED" && google_compute_global_forwarding_rule.redirect.load_balancing_scheme == "EXTERNAL_MANAGED" && google_compute_backend_service.app.load_balancing_scheme == "EXTERNAL_MANAGED"
    error_message = "Both forwarding rules and the backend service must use the global external Application Load Balancer scheme."
  }
  assert {
    condition     = google_compute_global_forwarding_rule.app.port_range == "443" && google_compute_global_forwarding_rule.app.target == google_compute_target_https_proxy.app.id && google_compute_global_forwarding_rule.redirect.port_range == "80" && google_compute_global_forwarding_rule.redirect.target == google_compute_target_http_proxy.redirect.id
    error_message = "Port 443 must lead to the HTTPS proxy and port 80 to the redirect proxy."
  }
  assert {
    condition     = google_compute_global_forwarding_rule.app.ip_address == google_compute_global_address.app.id && google_compute_global_forwarding_rule.redirect.ip_address == google_compute_global_address.app.id
    error_message = "Both forwarding rules must share the one reserved address."
  }
  assert {
    condition     = google_compute_target_http_proxy.redirect.url_map == google_compute_url_map.redirect.id && google_compute_url_map.redirect.default_service == null && length(google_compute_url_map.redirect.host_rule) == 0 && length(google_compute_url_map.redirect.path_matcher) == 0 && length(google_compute_url_map.redirect.default_route_action) == 0
    error_message = "The port-80 URL map must have no backend and no routes: plain HTTP is never served."
  }
  assert {
    condition     = google_compute_url_map.redirect.default_url_redirect[0].https_redirect == true && google_compute_url_map.redirect.default_url_redirect[0].redirect_response_code == "MOVED_PERMANENTLY_DEFAULT" && google_compute_url_map.redirect.default_url_redirect[0].host_redirect == null
    error_message = "The port-80 URL map must only redirect to HTTPS on the same host."
  }
  assert {
    condition     = google_compute_ssl_policy.app.min_tls_version == "TLS_1_2" && google_compute_ssl_policy.app.profile == "MODERN" && google_compute_target_https_proxy.app.ssl_policy == google_compute_ssl_policy.app.id
    error_message = "The HTTPS proxy must refuse anything older than TLS 1.2."
  }
  assert {
    condition     = google_compute_managed_ssl_certificate.app.managed[0].domains == tolist(["app.example.com"]) && google_compute_target_https_proxy.app.ssl_certificates == tolist([google_compute_managed_ssl_certificate.app.id]) && google_compute_target_https_proxy.app.url_map == google_compute_url_map.app.id
    error_message = "The HTTPS proxy must serve the Google-managed certificate for the hostname."
  }
  assert {
    condition     = google_compute_url_map.app.default_service == google_compute_backend_service.app.id && [for b in google_compute_backend_service.app.backend : b.group] == [google_compute_region_network_endpoint_group.app.id] && google_compute_region_network_endpoint_group.app.network_endpoint_type == "SERVERLESS" && google_compute_region_network_endpoint_group.app.cloud_run[0].service == "perimeter-app"
    error_message = "The load balancer's only backend must be the serverless NEG of the Cloud Run service."
  }
  assert {
    condition     = google_compute_backend_service.app.enable_cdn == true
    error_message = "Cloud CDN must be on for a public app."
  }
}

run "waf" {
  command = plan

  assert {
    condition     = google_compute_backend_service.app.security_policy == google_compute_security_policy.app.id
    error_message = "The Cloud Armor policy must be attached to the backend service."
  }
  assert {
    condition     = google_compute_security_policy_rule.waf.security_policy == "armor-app" && google_compute_security_policy_rule.waf.priority == 1000 && google_compute_security_policy_rule.waf.action == "deny(403)" && strcontains(google_compute_security_policy_rule.waf.match[0].expr[0].expression, "evaluatePreconfiguredWaf('sqli-v33-stable')") && strcontains(google_compute_security_policy_rule.waf.match[0].expr[0].expression, "evaluatePreconfiguredWaf('xss-v33-stable')")
    error_message = "Rule 1000 must deny SQL injection and cross-site scripting with 403."
  }
  assert {
    condition     = google_compute_security_policy_rule.throttle.security_policy == "armor-app" && google_compute_security_policy_rule.throttle.priority == 2000 && google_compute_security_policy_rule.throttle.action == "throttle" && google_compute_security_policy_rule.throttle.match[0].config[0].src_ip_ranges == tolist(["*"])
    error_message = "Rule 2000 must throttle every source address."
  }
  assert {
    condition     = google_compute_security_policy_rule.throttle.rate_limit_options[0].rate_limit_threshold[0].count == 100 && google_compute_security_policy_rule.throttle.rate_limit_options[0].rate_limit_threshold[0].interval_sec == 60 && google_compute_security_policy_rule.throttle.rate_limit_options[0].conform_action == "allow" && google_compute_security_policy_rule.throttle.rate_limit_options[0].exceed_action == "deny(429)" && google_compute_security_policy_rule.throttle.rate_limit_options[0].enforce_on_key == "IP"
    error_message = "The rate limit must be 100 requests in 60 seconds per address, answering 429 above it."
  }
  assert {
    condition     = google_compute_security_policy_rule.waf.preview == false && google_compute_security_policy_rule.throttle.preview == false && output.armor_enforcing == true
    error_message = "The Cloud Armor rules must enforce by default."
  }
  assert {
    condition     = google_compute_security_policy.app.adaptive_protection_config[0].layer_7_ddos_defense_config[0].enable == true
    error_message = "Layer-7 DDoS defense must be on."
  }
}

run "waf_preview" {
  command = plan
  variables {
    armor_preview = true
  }
  assert {
    condition     = google_compute_security_policy_rule.waf.preview == true && google_compute_security_policy_rule.throttle.preview == true && output.armor_enforcing == false
    error_message = "armor_preview = true must put both rules in preview and say so in the output."
  }
  assert {
    condition     = google_compute_backend_service.app.security_policy == google_compute_security_policy.app.id
    error_message = "A policy in preview must still be attached, or it logs nothing."
  }
}

run "egress_off_by_default" {
  command = plan

  assert {
    condition     = length(google_compute_network_firewall_policy.edge) == 0 && length(google_compute_network_firewall_policy_rule.allow_fqdns) == 0 && length(google_compute_network_firewall_policy_association.edge) == 0
    error_message = "No firewall policy may exist until create_egress is set."
  }
  assert {
    condition     = length(google_compute_router.edge) == 0 && length(google_compute_router_nat.edge) == 0
    error_message = "No Cloud NAT gateway may exist until create_egress is set: it is a way out to the internet."
  }
  assert {
    condition     = output.firewall_policy_name == null && output.nat_name == null && output.enforcement_order_instructions == null
    error_message = "The egress outputs must be empty while create_egress is false."
  }
}

run "egress_on" {
  command = plan
  variables {
    create_egress        = true
    egress_allowed_fqdns = ["api.stripe.com"]
  }
  assert {
    condition     = google_compute_network_firewall_policy_rule.allow_fqdns[0].firewall_policy == "fp-edge" && google_compute_network_firewall_policy_rule.allow_fqdns[0].direction == "EGRESS" && google_compute_network_firewall_policy_rule.allow_fqdns[0].action == "allow" && google_compute_network_firewall_policy_rule.allow_fqdns[0].enable_logging == true
    error_message = "The policy needs one logged egress allow."
  }
  assert {
    condition     = google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].src_ip_ranges == tolist(["10.0.1.0/24"])
    error_message = "The egress allow must be limited to the app subnet's range."
  }
  assert {
    condition     = google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].dest_fqdns == tolist(["api.stripe.com"]) && google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].dest_ip_ranges == null && length(google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].layer4_configs) == 1 && google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].layer4_configs[0].ip_protocol == "tcp" && google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].layer4_configs[0].ports == tolist(["443"])
    error_message = "The egress allow must reach the approved hostnames on tcp:443 and nothing else."
  }
  assert {
    condition     = google_compute_network_firewall_policy_association.edge[0].firewall_policy == "fp-edge" && google_compute_network_firewall_policy_association.edge[0].attachment_target == "projects/perimeter-prod/global/networks/net-perimeter"
    error_message = "The policy must be associated with the baseline network."
  }
  assert {
    condition     = google_compute_router.edge[0].network == "projects/perimeter-prod/global/networks/net-perimeter" && google_compute_router_nat.edge[0].router == "cr-edge" && google_compute_router_nat.edge[0].source_subnetwork_ip_ranges_to_nat == "LIST_OF_SUBNETWORKS" && [for s in google_compute_router_nat.edge[0].subnetwork : s.name] == ["projects/perimeter-prod/regions/us-central1/subnetworks/snet-app"]
    error_message = "Cloud NAT must serve the app subnet and no other."
  }
  assert {
    condition     = google_compute_router_nat.edge[0].log_config[0].enable == true && google_compute_router_nat.edge[0].log_config[0].filter == "ALL"
    error_message = "Cloud NAT must log every connection."
  }
  assert {
    condition     = strcontains(output.enforcement_order_instructions, "BEFORE_CLASSIC_FIREWALL") && strcontains(output.enforcement_order_instructions, "net-perimeter")
    error_message = "With egress on, the module must say how to set the network's enforcement order."
  }
}

run "egress_other_subnet" {
  command = plan
  variables {
    create_egress        = true
    egress_allowed_fqdns = ["api.stripe.com", "hooks.example.net"]
    subnet_name          = "snet-web"
    subnet_cidr          = "10.20.0.0/28"
  }
  assert {
    condition     = google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].src_ip_ranges == tolist(["10.20.0.0/28"]) && length(google_compute_network_firewall_policy_rule.allow_fqdns[0].match[0].dest_fqdns) == 2 && [for s in google_compute_router_nat.edge[0].subnetwork : s.name] == ["projects/perimeter-prod/regions/us-central1/subnetworks/snet-web"] && google_cloud_run_v2_service.app.template[0].vpc_access[0].network_interfaces[0].subnetwork == "snet-web"
    error_message = "The rule, the NAT gateway and Cloud Run must all follow the subnet inputs."
  }
}

run "egress_needs_a_destination" {
  command = plan
  variables {
    create_egress = true
  }
  expect_failures = [google_compute_network_firewall_policy_rule.allow_fqdns[0]]
}

run "iap" {
  command = plan
  variables {
    enable_iap  = true
    iap_members = ["user:alice@example.com", "group:staff@example.com"]
  }
  assert {
    condition     = google_cloud_run_v2_service.app.invoker_iam_disabled == false && google_cloud_run_v2_service.app.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
    error_message = "With Identity-Aware Proxy the invoker IAM check must be on, and ingress stays restricted."
  }
  assert {
    condition     = length(google_cloud_run_v2_service_iam_member.iap_invoker) == 1 && google_cloud_run_v2_service_iam_member.iap_invoker[0].role == "roles/run.invoker" && google_cloud_run_v2_service_iam_member.iap_invoker[0].member == "serviceAccount:service-123456789012@gcp-sa-iap.iam.gserviceaccount.com" && google_cloud_run_v2_service_iam_member.iap_invoker[0].name == "perimeter-app"
    error_message = "Only the IAP service agent may be granted run.invoker."
  }
  assert {
    condition     = google_compute_backend_service.app.iap[0].enabled == true && google_compute_backend_service.app.enable_cdn == false
    error_message = "IAP must be on for the backend service, with Cloud CDN off because the two cannot be combined."
  }
  assert {
    condition     = length(google_iap_web_backend_service_iam_member.users) == 2 && alltrue([for m in google_iap_web_backend_service_iam_member.users : m.role == "roles/iap.httpsResourceAccessor" && m.web_backend_service == "bes-app"]) && google_iap_web_backend_service_iam_member.users["user:alice@example.com"].member == "user:alice@example.com"
    error_message = "Each listed member, and nobody else, gets the IAP-secured Web App User role on the backend service."
  }
  assert {
    condition     = google_compute_backend_service.app.security_policy == google_compute_security_policy.app.id
    error_message = "Cloud Armor stays in front with IAP on."
  }
}

run "iap_members_ignored_without_iap" {
  command = plan
  variables {
    iap_members = ["user:alice@example.com"]
  }
  assert {
    condition     = length(google_iap_web_backend_service_iam_member.users) == 0 && length(google_cloud_run_v2_service_iam_member.iap_invoker) == 0 && google_cloud_run_v2_service.app.invoker_iam_disabled == true
    error_message = "iap_members alone must change nothing: enable_iap is the switch."
  }
}

run "edge_logging" {
  command = plan

  assert {
    condition     = google_compute_backend_service.app.log_config[0].enable == true && google_compute_backend_service.app.log_config[0].sample_rate == 1
    error_message = "The load balancer must log every request, which includes the Cloud Armor decisions."
  }
  assert {
    condition     = google_logging_project_sink.edge.name == "perimeter-edge-logs" && google_logging_project_sink.edge.destination == "logging.googleapis.com/projects/perimeter-prod/locations/us-central1/buckets/perimeter-logs"
    error_message = "The edge sink must route to the baseline's regional log bucket."
  }
  assert {
    condition     = strcontains(google_logging_project_sink.edge.filter, "resource.type=\"http_load_balancer\"") && strcontains(google_logging_project_sink.edge.filter, "resource.labels.service_name=\"perimeter-app\"") && strcontains(google_logging_project_sink.edge.filter, "log_id(\"compute.googleapis.com/nat_flows\")") && !strcontains(google_logging_project_sink.edge.filter, "\r")
    error_message = "The edge sink must carry load balancer, Cloud Run and Cloud NAT logs, with LF line endings."
  }
}

run "invalid_hostname" {
  command = plan
  variables {
    hostname = "https://app.example.com"
  }
  expect_failures = [var.hostname]
}

run "invalid_wildcard_hostname" {
  command = plan
  variables {
    hostname = "*.example.com"
  }
  expect_failures = [var.hostname]
}

run "invalid_subnet_cidr" {
  command = plan
  variables {
    subnet_cidr = "0.0.0.0/0"
  }
  expect_failures = [var.subnet_cidr]
}

run "invalid_egress_fqdn" {
  command = plan
  variables {
    create_egress        = true
    egress_allowed_fqdns = ["*.stripe.com"]
  }
  expect_failures = [var.egress_allowed_fqdns]
}

run "invalid_iap_member" {
  command = plan
  variables {
    enable_iap  = true
    iap_members = ["allUsers"]
  }
  expect_failures = [var.iap_members]
}

run "invalid_rate_limit_interval" {
  command = plan
  variables {
    rate_limit_interval_sec = 45
  }
  expect_failures = [var.rate_limit_interval_sec]
}

run "invalid_sample_rate" {
  command = plan
  variables {
    lb_log_sample_rate = 0
  }
  expect_failures = [var.lb_log_sample_rate]
}
