output "id" {
  value = azurerm_key_vault.this.id
}

output "uri" {
  value = azurerm_key_vault.this.vault_uri
}

output "name" {
  value = azurerm_key_vault.this.name
}

# Versionless ids for binding into container apps (resolve latest at revision start).
output "secret_versionless_ids" {
  value = { for k, s in azurerm_key_vault_secret.seed : k => s.versionless_id }
}
