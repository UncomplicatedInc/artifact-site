# ---------------------------------------------------------------------------
# dns-cloudflare module — inputs
# Single-host custom domains, fully Terraform-managed: Cloudflare A-record +
# asuid TXT validation + Azure Container Apps MANAGED certificate (HTTP
# validation). A-records ONLY (no CNAME). NO wildcard support — see the wildcard
# runbook in references/dns-cloudflare.md and dns-wildcard.tf.example.
# ---------------------------------------------------------------------------

variable "bindings" {
  description = <<-EOT
    Map of custom-domain bindings, keyed by a short id (e.g. "api", "web").
    Each value:
      fqdn             = full hostname, e.g. "api.example.com" (apex or subdomain)
      container_app_id = the azurerm_container_app id to bind the domain to
      verification_id  = that container app's custom_domain_verification_id
                         (azurerm_container_app.<app>.custom_domain_verification_id)
  EOT
  type = map(object({
    fqdn             = string
    container_app_id = string
    verification_id  = string
  }))
}

variable "container_app_environment_id" {
  description = "ID of the Container App Environment (managed certs live on the environment)."
  type        = string
}

variable "cae_static_ip" {
  description = "Static inbound IP of the Container App Environment (azurerm_container_app_environment.<x>.static_ip_address). A-records point here."
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID for the domain."
  type        = string
}

variable "propagation_delay" {
  description = "Wait between creating DNS records and requesting the managed cert, to absorb DNS propagation."
  type        = string
  default     = "120s"
}

variable "container_app_api_version" {
  description = "ARM API version used by the azapi destroy-time unbind."
  type        = string
  default     = "2024-03-01"
}
