# container-env — Log Analytics workspace + Container App Environment.
# Exports static_ip_address and custom_domain_verification_id used by the
# dns-cloudflare module (A-record + asuid TXT). See references/dns-cloudflare.md.

resource "azurerm_log_analytics_workspace" "this" {
  name                = var.law_name
  resource_group_name = var.resource_group_name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = var.log_retention_in_days
  tags                = var.tags
}

resource "azurerm_container_app_environment" "this" {
  name                       = var.cae_name
  resource_group_name        = var.resource_group_name
  location                   = var.location
  log_analytics_workspace_id = azurerm_log_analytics_workspace.this.id
  tags                       = var.tags
}
