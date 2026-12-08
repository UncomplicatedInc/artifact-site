# ---------------------------------------------------------------------------
# dns-cloudflare module — outputs
# ---------------------------------------------------------------------------

output "bound_fqdns" {
  description = "Map of binding key => bound custom-domain FQDN."
  value       = { for k, d in azurerm_container_app_custom_domain.this : k => d.name }
}

output "managed_certificate_ids" {
  description = "Map of binding key => managed certificate resource ID."
  value       = { for k, c in azurerm_container_app_environment_managed_certificate.this : k => c.id }
}

output "a_record_ids" {
  value = { for k, r in cloudflare_dns_record.a : k => r.id }
}
