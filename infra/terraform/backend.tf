# backend.tf — PARTIAL backend. Values are injected at `terraform init` time so
# the same config serves every environment; only the state `key` differs.
#
# The CD workflow runs:
#
#   terraform init \
#     -backend-config="resource_group_name=<ProjectCode>-Prod-RG" \
#     -backend-config="storage_account_name=<projectcode>prodtfstate" \
#     -backend-config="container_name=tfstate" \
#     -backend-config="key=<env>.tfstate"      # dev.tfstate | stage.tfstate | prod.tfstate
#
# The shared state storage account lives in the PROD resource group and is
# created by bootstrap.ps1 (chicken-and-egg with state). Lower environments
# write their own state blob (key) into that same shared account.
#
# OIDC + Entra data-plane auth for the backend come from environment variables
# exported by the workflow:
#   ARM_USE_OIDC=true
#   ARM_USE_AZUREAD=true   (a.k.a. use_azuread_auth — read/write state without a key)
#   ARM_CLIENT_ID / ARM_TENANT_ID / ARM_SUBSCRIPTION_ID  (from GitHub vars)
#
# See references/terraform.md, references/oidc-auth.md, references/pitfalls.md.

terraform {
  backend "azurerm" {
    use_oidc         = true
    use_azuread_auth = true
    # resource_group_name / storage_account_name / container_name / key
    # are supplied via -backend-config at init.
  }
}
