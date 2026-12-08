# storage — per-env application storage account (hardened defaults), plus an
# optional Azure Files share for apps that need a persistent POSIX-ish volume.
#
# Shared-key access stays ENABLED: Container Apps mounts an SMB Azure Files share
# with the account key (azurerm_container_app_environment_storage.access_key);
# there is no managed-identity mount for SMB.

resource "azurerm_storage_account" "this" {
  name                            = var.name
  resource_group_name             = var.resource_group_name
  location                        = var.location
  account_tier                    = "Standard"
  account_replication_type        = var.replication_type
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = true
  tags                            = var.tags

  share_properties {
    retention_policy {
      days = var.share_soft_delete_days # soft-delete for deleted shares
    }
  }
}

resource "azurerm_storage_share" "this" {
  count              = var.file_share_name != "" ? 1 : 0
  name               = var.file_share_name
  storage_account_id = azurerm_storage_account.this.id
  quota              = var.file_share_quota_gb

  lifecycle {
    prevent_destroy = true # uploaded files live here
  }
}
