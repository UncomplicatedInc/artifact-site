output "id" {
  value = azurerm_storage_account.this.id
}

output "name" {
  value = azurerm_storage_account.this.name
}

output "primary_blob_endpoint" {
  value = azurerm_storage_account.this.primary_blob_endpoint
}

output "primary_access_key" {
  description = "Used only to register the SMB share with the Container App Environment."
  value       = azurerm_storage_account.this.primary_access_key
  sensitive   = true
}

output "file_share_name" {
  value = try(azurerm_storage_share.this[0].name, "")
}
