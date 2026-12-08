# outputs.tf — consumed by the CD workflow (terraform output -raw <name>).
# setup-terraform must run with terraform_wrapper:false so these are clean.

output "web_app_name" {
  value = module.web.name
}

output "web_fqdn" {
  description = "Azure-generated hostname (always reachable, even before the custom domain)."
  value       = module.web.fqdn
}

output "public_url" {
  description = "ARTIFACT_PUBLIC_URL as configured on the app."
  value       = local.public_url
}

output "resource_group_name" {
  value = data.azurerm_resource_group.env.name
}

output "acr_login_server" {
  value = module.acr.login_server
}

output "key_vault_name" {
  value = module.keyvault.name
}

output "storage_account_name" {
  value = module.app_storage.name
}

output "cae_static_ip" {
  description = "Custom-domain A records point here."
  value       = module.container_env.static_ip_address
}

output "web_identity_principal_id" {
  value = module.web.identity_principal_id
}
