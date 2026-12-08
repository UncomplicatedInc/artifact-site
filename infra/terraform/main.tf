# main.tf — composes artifact-site for ONE environment.
#
#   Container App (Next.js, :4300, exactly 1 replica)
#     ├─ /data           ← Azure Files share (uploaded files; local storage driver)
#     ├─ ARTIFACT_DATABASE_URL        ← Key Vault (Terraform-generated, Postgres URL)
#     ├─ ARTIFACT_OIDC_CLIENT_SECRET  ← Key Vault (synced from GitHub by CD)
#     └─ ARTIFACT_PUBLIC_URL / OIDC client id / admin emails ← plain env (GitHub vars)
#   Database: shared UncomplicatedTools Postgres server (see the PostgreSQL section)
#   Cloudflare A + asuid TXT → managed certificate (when web_domain is set)
#
# Why ONE replica: with the local storage driver the app keeps uploads on /data and
# upstream supports multiple replicas only with S3-compatible storage (DEPLOY.md).
#
# Resource groups are created by bootstrap.ps1 and consumed here as data sources.
# The shared ACR + TF-state account live in the Prod RG.

data "azurerm_client_config" "current" {}

data "azurerm_resource_group" "env" {
  name = local.names.resource_group
}

module "acr" {
  source              = "./modules/container-registry"
  name                = var.shared_acr_name
  resource_group_name = var.shared_acr_resource_group
  create              = false
}

module "container_env" {
  source              = "./modules/container-env"
  cae_name            = local.names.cae
  law_name            = local.names.law
  resource_group_name = data.azurerm_resource_group.env.name
  location            = var.location
  tags                = local.common_tags
}

# --- Key Vault -----------------------------------------------------------------
# app_secrets = GitHub-synced secrets: seeded "unset" here, real value written by
# CD ("Sync secrets into Key Vault"). KV names allow only [A-Za-z0-9-], so each is
# mapped to its env var explicitly in local.secret_env below (this is a Node app,
# not the .NET "--" -> "__" convention).
module "keyvault" {
  source                = "./modules/keyvault"
  name                  = local.names.key_vault
  resource_group_name   = data.azurerm_resource_group.env.name
  location              = var.location
  tenant_id             = var.tenant_id
  purge_protection      = var.environment == "prod"
  officer_principal_ids = [var.deploy_identity_object_id]
  app_secrets = {
    "artifact-oidc-client-secret" = "unset"
  }
  tags = local.common_tags
}

# --- PostgreSQL (metadata) — SHARED server, not owned here ------------------------
# The server lives in UncomplicatedTools-RG and is managed by the
# UncomplicatedInc/uncomplicated-infra repo, which creates this project's database
# + login role and publishes its URL as a secret in the tools Key Vault. That stack
# grants THIS project's deploy identity "Key Vault Secrets User" on that one
# secret, so this read works only after the artifacts entry exists there.
data "azurerm_key_vault" "tools" {
  provider            = azurerm.tools
  name                = var.shared_pg_key_vault_name
  resource_group_name = var.shared_pg_resource_group
}

data "azurerm_key_vault_secret" "database_url" {
  provider     = azurerm.tools
  name         = var.shared_pg_secret_name
  key_vault_id = data.azurerm_key_vault.tools.id
}

# Copied into this project's own vault so the app's identity needs no rights on
# the shared vault. Terraform owns the value (no ignore_changes): a rotation in the
# shared stack propagates on the next deploy, which also creates a new revision.
resource "azurerm_key_vault_secret" "database_url" {
  name         = "artifact-database-url"
  value        = data.azurerm_key_vault_secret.database_url.value
  key_vault_id = module.keyvault.id
  content_type = "postgres-url"

  depends_on = [module.keyvault]
}

# --- Uploaded files: Azure Files share mounted at /data --------------------------
module "app_storage" {
  source              = "./modules/storage"
  name                = local.names.app_storage
  resource_group_name = data.azurerm_resource_group.env.name
  location            = var.location
  replication_type    = var.storage_replication_type
  file_share_name     = "data"
  file_share_quota_gb = var.file_share_quota_gb
  tags                = local.common_tags
}

resource "azurerm_container_app_environment_storage" "data" {
  name                         = "data"
  container_app_environment_id = module.container_env.id
  account_name                 = module.app_storage.name
  share_name                   = module.app_storage.file_share_name
  access_key                   = module.app_storage.primary_access_key
  access_mode                  = "ReadWrite"
}

# --- The app ----------------------------------------------------------------------
locals {
  # Azure-generated hostname, computed from the environment (not the app) so it can
  # feed the app's own env without a cycle.
  default_fqdn = "${local.names.web_app}.${module.container_env.default_domain}"
  public_url   = var.web_domain != "" ? "https://${var.web_domain}" : "https://${local.default_fqdn}"

  # container-secret-name => versionless Key Vault secret id
  secret_refs = {
    "oidc-client-secret" = module.keyvault.secret_versionless_ids["artifact-oidc-client-secret"]
    "database-url"       = azurerm_key_vault_secret.database_url.versionless_id
  }
  # ENV_VAR => container-secret-name
  secret_env = merge(
    { ARTIFACT_DATABASE_URL = "database-url" },
    var.oidc_client_id != "" ? { ARTIFACT_OIDC_CLIENT_SECRET = "oidc-client-secret" } : {},
  )

  app_env = merge(
    {
      ARTIFACT_PUBLIC_URL         = local.public_url
      ARTIFACT_CREATE_POLICY      = var.create_policy
      ARTIFACT_DEFAULT_VISIBILITY = var.default_visibility
    },
    # OIDC only once a client id is configured — a half-configured issuer would
    # send every sign-in to Google with an empty client id.
    var.oidc_client_id != "" ? {
      ARTIFACT_OIDC_ISSUER    = var.oidc_issuer
      ARTIFACT_OIDC_CLIENT_ID = var.oidc_client_id
    } : {},
    var.admin_emails != "" ? { ARTIFACT_ADMIN_EMAILS = var.admin_emails } : {},
    var.app_config,
  )
}

module "web" {
  source                       = "./modules/container-app"
  name                         = local.names.web_app
  identity_name                = local.names.web_identity
  resource_group_name          = data.azurerm_resource_group.env.name
  location                     = var.location
  container_app_environment_id = module.container_env.id
  image                        = var.web_image
  target_port                  = var.web_target_port
  cpu                          = var.web_cpu
  memory                       = var.web_memory
  min_replicas                 = 1
  max_replicas                 = 1 # local storage driver: single replica only
  health_path                  = var.health_path
  acr_id                       = module.acr.id
  acr_login_server             = module.acr.login_server
  key_vault_id                 = module.keyvault.id
  secret_refs                  = local.secret_refs
  env_secrets                  = local.secret_env
  env_plain                    = local.app_env

  volumes = {
    data = {
      storage_name = azurerm_container_app_environment_storage.data.name
      mount_path   = "/data"
      # SMB has no chown: present the share as the image's app user (uid/gid 1001)
      # so docker-entrypoint.sh's writability check passes.
      mount_options = "uid=1001,gid=1001,dir_mode=0750,file_mode=0640,mfsymlinks"
    }
  }

  tags = local.common_tags
}

# --- Custom domain (Cloudflare, A-record only) ------------------------------------
module "dns" {
  source = "./modules/dns-cloudflare"
  count  = var.web_domain != "" ? 1 : 0
  bindings = {
    web = {
      fqdn             = var.web_domain
      container_app_id = module.web.id
      verification_id  = module.web.custom_domain_verification_id
    }
  }
  container_app_environment_id = module.container_env.id
  cae_static_ip                = module.container_env.static_ip_address
  cloudflare_zone_id           = var.cloudflare_zone_id
}
