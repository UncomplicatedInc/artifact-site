# ---------------------------------------------------------------------------
# dns-cloudflare module — single-host custom domain (A-record only)
#
# Flow per host:
#   1. Cloudflare A record   <fqdn>        -> CAE static IP   (proxied = false)
#   2. Cloudflare TXT record asuid.<fqdn>  -> verification_id (proxied = false)
#   3. wait for DNS propagation (time_sleep)
#   4. azurerm_container_app_custom_domain  (binding, managed cert => no cert id)
#   5. azurerm_container_app_environment_managed_certificate (HTTP validation)
#   6. azapi destroy-time unbind so a bound managed cert can't block destroy
#
# WHY A-RECORDS (not CNAME): an A record to the Container App Environment's
# static inbound IP works for BOTH apex and subdomains, so we never need CNAME.
#
# HARD RULE: proxied = false (grey cloud). A Cloudflare-proxied (orange cloud)
# record hides the origin from the certificate authority and breaks Azure
# managed-certificate ISSUANCE and AUTO-RENEWAL. ttl = 1 means "automatic"
# (required for non-proxied records).
# ---------------------------------------------------------------------------

terraform {
  required_providers {
    azurerm    = { source = "hashicorp/azurerm", version = "~> 4.0" }
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
    time       = { source = "hashicorp/time", version = "~> 0.12" }
    azapi      = { source = "azure/azapi", version = "~> 2.0" }
  }
}

# 1. A record: <fqdn> -> Container App Environment static IP.
#    cloudflare v5: `name` is the FULL FQDN; `proxied` defaults false but we are
#    explicit; ttl = 1 = automatic.
resource "cloudflare_dns_record" "a" {
  for_each = var.bindings

  zone_id = var.cloudflare_zone_id
  name    = each.value.fqdn
  type    = "A"
  content = var.cae_static_ip
  ttl     = 1
  proxied = false
  comment = "Container Apps custom domain (managed by Terraform). DNS-only required for Azure managed cert."
}

# 2. TXT validation record: asuid.<fqdn> -> the app's custom_domain_verification_id.
resource "cloudflare_dns_record" "asuid" {
  for_each = var.bindings

  zone_id = var.cloudflare_zone_id
  name    = "asuid.${each.value.fqdn}"
  type    = "TXT"
  content = each.value.verification_id
  ttl     = 1
  proxied = false
  comment = "Azure Container Apps domain-control validation (asuid)."
}

# 3. Absorb DNS propagation before asking Azure to validate / issue the cert.
resource "time_sleep" "propagation" {
  depends_on      = [cloudflare_dns_record.a, cloudflare_dns_record.asuid]
  create_duration = var.propagation_delay

  # Re-wait if any binding changes.
  triggers = { fqdns = join(",", [for b in var.bindings : b.fqdn]) }
}

# 4. Bind the custom domain to the container app. For a MANAGED certificate we
#    OMIT certificate_binding_type + container_app_environment_certificate_id and
#    ignore_changes them, because Azure sets them asynchronously after issuance.
resource "azurerm_container_app_custom_domain" "this" {
  for_each = var.bindings

  # Robust even if a caller passes the asuid TXT fqdn by mistake.
  name             = trimsuffix(trimprefix(each.value.fqdn, "asuid."), ".")
  container_app_id = each.value.container_app_id

  depends_on = [time_sleep.propagation]

  lifecycle {
    ignore_changes = [certificate_binding_type, container_app_environment_certificate_id]
  }
}

# 5. Azure-managed certificate (free, auto-renewing). HTTP validation works for
#    A-record / apex hosts (CNAME validation is only for CNAME setups).
resource "azurerm_container_app_environment_managed_certificate" "this" {
  for_each = var.bindings

  name                         = "${replace(each.value.fqdn, ".", "-")}-cert"
  container_app_environment_id = var.container_app_environment_id
  subject_name                 = each.value.fqdn
  domain_control_validation    = "HTTP"

  depends_on = [azurerm_container_app_custom_domain.this]
}

# 6. Destroy-time safety net: a bound managed certificate can't be deleted while
#    the app still references the custom domain, which deadlocks `terraform
#    destroy`. PATCH the app's ingress.customDomains to empty just before destroy.
resource "azapi_resource_action" "unbind_on_destroy" {
  for_each = var.bindings

  type        = "Microsoft.App/containerApps@${var.container_app_api_version}"
  resource_id = each.value.container_app_id
  method      = "PATCH"
  when        = "destroy"

  body = {
    properties = {
      configuration = {
        ingress = {
          customDomains = []
        }
      }
    }
  }
}
