# container-registry — the ACR is SHARED across all environments and lives in
# the Prod RG. Normally it is created by bootstrap.ps1 and consumed here as a
# DATA source. An optional create path exists only for a first-time prod
# bootstrap done through Terraform. See references/terraform.md.

resource "azurerm_container_registry" "this" {
  count               = var.create ? 1 : 0
  name                = var.name
  resource_group_name = var.resource_group_name
  location            = var.location
  sku                 = "Standard"
  admin_enabled       = false # pull via managed identity, never admin creds
  tags                = var.tags
}

data "azurerm_container_registry" "this" {
  count               = var.create ? 0 : 1
  name                = var.name
  resource_group_name = var.resource_group_name
}

locals {
  acr_id           = var.create ? azurerm_container_registry.this[0].id : data.azurerm_container_registry.this[0].id
  acr_login_server = var.create ? azurerm_container_registry.this[0].login_server : data.azurerm_container_registry.this[0].login_server
}
