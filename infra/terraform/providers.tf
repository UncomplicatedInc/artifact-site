# providers.tf — provider configuration.
# Auth is OIDC/keyless in CI: the workflow exports ARM_USE_OIDC=true and
# ARM_CLIENT_ID/ARM_TENANT_ID/ARM_SUBSCRIPTION_ID from GitHub `vars`.
# See references/oidc-auth.md and references/pitfalls.md.

provider "azurerm" {
  features {
    key_vault {
      # Let `terraform destroy` recover soft-deleted vaults in lower envs.
      # Prod sets purge_protection on the vault itself (see modules/keyvault).
      purge_soft_delete_on_destroy = true
    }
    resource_group {
      prevent_deletion_if_contains_resources = false
    }
  }

  subscription_id = var.subscription_id
  tenant_id       = var.tenant_id

  # Keyless. In CI these are no-ops because ARM_USE_OIDC=true is set in the
  # environment; locally they let `az login` flow through.
  use_oidc = true

  # Authenticate the storage state backend with Entra (data plane) rather than
  # a storage account key. Pairs with use_azuread_auth on the backend.
  storage_use_azuread = true
}

# Reads the shared UncomplicatedTools Key Vault, which may sit in another
# subscription of the same tenant. Defaults to this project's subscription.
provider "azurerm" {
  alias = "tools"
  features {}

  subscription_id     = var.shared_pg_subscription_id != "" ? var.shared_pg_subscription_id : var.subscription_id
  tenant_id           = var.tenant_id
  use_oidc            = true
  storage_use_azuread = true
}

provider "azuread" {
  tenant_id = var.tenant_id
  use_oidc  = true
}

# Cloudflare is only exercised when a custom domain is configured. When
# cloudflare_api_token is "" the provider is declared but no resources use it,
# so plans for domain-less projects still succeed.
provider "cloudflare" {
  api_token = var.cloudflare_api_token != "" ? var.cloudflare_api_token : null
}

# Used by modules/dns-cloudflare for the destroy-time custom-domain unbind.
# Authenticates from the same OIDC/ARM_* environment as azurerm.
provider "azapi" {
  use_oidc = true
}
