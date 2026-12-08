output "id" {
  value = azurerm_container_app_environment.this.id
}

output "name" {
  value = azurerm_container_app_environment.this.name
}

output "static_ip_address" {
  description = "Inbound static IP — point custom-domain A records here."
  value       = azurerm_container_app_environment.this.static_ip_address
}

output "custom_domain_verification_id" {
  description = "Value for the asuid.<host> TXT record."
  value       = azurerm_container_app_environment.this.custom_domain_verification_id
}

output "default_domain" {
  value = azurerm_container_app_environment.this.default_domain
}

output "log_analytics_workspace_id" {
  value = azurerm_log_analytics_workspace.this.id
}
