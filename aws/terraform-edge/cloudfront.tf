# §6 CDN at the edge, and the secret that locks the origin to it.

# Only CloudFront and the load balancer's listener rule know this value. It is
# generated here so it never has to be typed or stored in a variable file. It
# is in the Terraform state, so keep the state private. To rotate it:
#   terraform apply -replace=random_password.origin_secret
resource "random_password" "origin_secret" {
  length  = 40
  special = false # a listener rule treats * and ? as wildcards
}

# AWS-managed policies, looked up by name. No caching by default, which is the
# safe choice for an app behind a login: add cache behaviors for static paths.
data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

# Pass the viewer's Host header, cookies and query string to the app. The Host
# header matters: it is how the load balancer's certificate for the hostname
# is accepted by CloudFront when it connects to the load balancer's DNS name.
data "aws_cloudfront_origin_request_policy" "all_viewer" {
  name = "Managed-AllViewer"
}

# Adds Strict-Transport-Security (HSTS) and the other standard security
# headers to every response.
data "aws_cloudfront_response_headers_policy" "security" {
  name = "Managed-SecurityHeadersPolicy"
}

resource "aws_cloudfront_distribution" "edge" {
  comment         = "${var.name} public edge for ${var.hostname}"
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  aliases         = [var.hostname]

  # The WAF from section 4 is attached here, so bad requests are dropped
  # before they reach the region.
  web_acl_id = aws_wafv2_web_acl.edge.arn

  origin {
    origin_id   = "alb"
    domain_name = aws_lb.edge.dns_name

    custom_origin_config {
      origin_protocol_policy = "https-only"
      http_port              = 80
      https_port             = 443
      origin_ssl_protocols   = ["TLSv1.2"]
    }

    # Lock 1 of 2: the load balancer forwards a request only if it has this.
    custom_header {
      name  = local.origin_secret_header
      value = random_password.origin_secret.result
    }
  }

  default_cache_behavior {
    target_origin_id           = "alb"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer.id
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.security.id
  }

  viewer_certificate {
    acm_certificate_arn      = var.cloudfront_certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = { Name = "${var.name}-edge" }
}

# Point the hostname at CloudFront, when the zone is given.
resource "aws_route53_record" "hostname" {
  for_each = var.route53_zone_id == null ? toset([]) : toset(["A", "AAAA"])

  zone_id = var.route53_zone_id
  name    = var.hostname
  type    = each.value

  alias {
    name                   = aws_cloudfront_distribution.edge.domain_name
    zone_id                = aws_cloudfront_distribution.edge.hosted_zone_id
    evaluate_target_health = false
  }
}
