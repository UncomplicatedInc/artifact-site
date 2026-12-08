# versions.tf — provider + Terraform version pins for the app stack.
# See references/terraform.md and references/naming.md for the conventions.

terraform {
  required_version = ">= 1.10"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
    # Only used when a project binds a custom domain (api_domain / web_domain set).
    # Harmless to keep declared even if unused.
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    # Used by modules/dns-cloudflare (propagation wait + destroy-time unbind).
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.0"
    }
  }
}
