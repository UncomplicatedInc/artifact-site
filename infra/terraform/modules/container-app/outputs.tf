output "name" {
  value = azurerm_container_app.this.name
}

output "id" {
  value = azurerm_container_app.this.id
}

output "fqdn" {
  description = "Azure-generated ingress FQDN."
  value       = try(azurerm_container_app.this.ingress[0].fqdn, null)
}

output "custom_domain_verification_id" {
  description = "Per-app verification id for the asuid.<host> TXT record."
  value       = azurerm_container_app.this.custom_domain_verification_id
}

output "identity_id" {
  value = azurerm_user_assigned_identity.this.id
}

output "identity_principal_id" {
  value = azurerm_user_assigned_identity.this.principal_id
}

output "identity_client_id" {
  description = "Set as AZURE_CLIENT_ID env so DefaultAzureCredential picks this MI."
  value       = azurerm_user_assigned_identity.this.client_id
}
