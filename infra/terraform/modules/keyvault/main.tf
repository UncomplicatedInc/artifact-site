# keyvault — RBAC-authorized Key Vault. App identities get "Key Vault Secrets
# User" (granted in the container-app module, scoped to this vault's id). The
# deploy SP gets "Key Vault Secrets Officer" here so the CD sync-secrets step can
# write. See references/keyvault-secrets.md.

resource "azurerm_key_vault" "this" {
  name                       = var.name
  resource_group_name        = var.resource_group_name
  location                   = var.location
  tenant_id                  = var.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = var.purge_protection
  soft_delete_retention_days = var.soft_delete_retention_days
  tags                       = var.tags
}

resource "azurerm_role_assignment" "secrets_officer" {
  for_each                         = toset(var.officer_principal_ids)
  scope                            = azurerm_key_vault.this.id
  role_definition_name             = "Key Vault Secrets Officer"
  principal_id                     = each.value
  skip_service_principal_aad_check = true
}

# Seed each declared secret once. The real value is pushed by CD at deploy; we
# never let `terraform apply` overwrite it (ignore_changes on value). A blank
# value would error, so seed "unset".
resource "azurerm_key_vault_secret" "seed" {
  for_each     = var.app_secrets
  name         = each.key
  value        = each.value == "" ? "unset" : each.value
  key_vault_id = azurerm_key_vault.this.id

  depends_on = [azurerm_role_assignment.secrets_officer]

  lifecycle {
    ignore_changes = [value]
  }
}
