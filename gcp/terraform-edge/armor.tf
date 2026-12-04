# The WAF (section 3 of ../public-edge.md): a Cloud Armor security policy,
# attached to the backend service in main.tf. Requests that match no rule
# below fall to the policy's built-in default rule, which allows them.

resource "google_compute_security_policy" "app" {
  name        = "armor-app"
  description = "edge WAF for ${var.name}-app"

  # Layer-7 DDoS defense: Adaptive Protection learns the normal traffic and
  # raises an alert, with a suggested rule, when an attack departs from it.
  adaptive_protection_config {
    layer_7_ddos_defense_config {
      enable = true
    }
  }
}

# Preconfigured OWASP rules for SQL injection and cross-site scripting.
resource "google_compute_security_policy_rule" "waf" {
  security_policy = google_compute_security_policy.app.name
  priority        = 1000
  description     = "Block SQL injection and cross-site scripting"
  action          = "deny(403)"
  preview         = var.armor_preview

  match {
    expr {
      expression = "evaluatePreconfiguredWaf('sqli-v33-stable') || evaluatePreconfiguredWaf('xss-v33-stable')"
    }
  }
}

# Per-address rate limit: within the limit a request is allowed, above it the
# client gets 429 until the window has passed.
resource "google_compute_security_policy_rule" "throttle" {
  security_policy = google_compute_security_policy.app.name
  priority        = 2000
  description     = "Rate limit each client address"
  action          = "throttle"
  preview         = var.armor_preview

  match {
    versioned_expr = "SRC_IPS_V1"

    config {
      src_ip_ranges = ["*"]
    }
  }

  rate_limit_options {
    conform_action = "allow"
    exceed_action  = "deny(429)"
    enforce_on_key = "IP"

    rate_limit_threshold {
      count        = var.rate_limit_count
      interval_sec = var.rate_limit_interval_sec
    }
  }
}
