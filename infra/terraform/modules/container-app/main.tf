# container-app — reusable module for BOTH the API and the frontend.
#
# Critical ordering (see references/pitfalls.md "first-revision deadlock"):
#   user-assigned identity + its AcrPull and Key Vault Secrets User role
#   assignments are created BEFORE the app, and the app depends_on them.
#   A system-assigned identity would deadlock on a fresh subscription because
#   the first revision needs pull/secret access that can't be granted until the
#   app (and thus the identity) exists.
#
# CD owns the running IMAGE — lifecycle.ignore_changes keeps every `terraform apply`
# from reverting what `az containerapp update --image` set. Terraform still owns
# config env (CORS, connection strings, KV secret refs) so config changes propagate.

resource "azurerm_user_assigned_identity" "this" {
  name                = var.identity_name
  resource_group_name = var.resource_group_name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_role_assignment" "acr_pull" {
  scope                            = var.acr_id
  role_definition_name             = "AcrPull"
  principal_id                     = azurerm_user_assigned_identity.this.principal_id
  skip_service_principal_aad_check = true # tolerate just-created-identity propagation lag
}

resource "azurerm_role_assignment" "kv_secrets_user" {
  scope                            = var.key_vault_id
  role_definition_name             = "Key Vault Secrets User"
  principal_id                     = azurerm_user_assigned_identity.this.principal_id
  skip_service_principal_aad_check = true
}

resource "azurerm_container_app" "this" {
  name                         = var.name
  resource_group_name          = var.resource_group_name
  container_app_environment_id = var.container_app_environment_id
  revision_mode                = "Single"
  tags                         = var.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.this.id]
  }

  registry {
    server   = var.acr_login_server
    identity = azurerm_user_assigned_identity.this.id
  }

  # Key Vault-backed secrets, resolved at revision start via the app identity.
  dynamic "secret" {
    for_each = var.secret_refs
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.this.id
    }
  }

  template {
    min_replicas = var.min_replicas
    max_replicas = var.max_replicas

    # Persistent Azure Files volumes (registered on the environment by the caller
    # via azurerm_container_app_environment_storage).
    dynamic "volume" {
      for_each = var.volumes
      content {
        name          = volume.key
        storage_type  = "AzureFile"
        storage_name  = volume.value.storage_name
        mount_options = volume.value.mount_options
      }
    }

    container {
      name   = "app"
      image  = var.image
      cpu    = var.cpu
      memory = var.memory

      dynamic "volume_mounts" {
        for_each = var.volumes
        content {
          name = volume_mounts.key
          path = volume_mounts.value.mount_path
        }
      }

      # HTTP probes on var.health_path ("" = platform default TCP probes only).
      # Startup is generous: the first boot runs database migrations.
      dynamic "startup_probe" {
        for_each = var.health_path != "" ? [1] : []
        content {
          transport               = "HTTP"
          port                    = var.target_port
          path                    = var.health_path
          interval_seconds        = 10
          timeout                 = 5
          failure_count_threshold = var.startup_failure_threshold
        }
      }

      dynamic "liveness_probe" {
        for_each = var.health_path != "" ? [1] : []
        content {
          transport               = "HTTP"
          port                    = var.target_port
          path                    = var.health_path
          interval_seconds        = 30
          timeout                 = 5
          failure_count_threshold = 3
        }
      }

      dynamic "readiness_probe" {
        for_each = var.health_path != "" ? [1] : []
        content {
          transport               = "HTTP"
          port                    = var.target_port
          path                    = var.health_path
          interval_seconds        = 10
          timeout                 = 5
          failure_count_threshold = 3
        }
      }

      # Secret-backed env vars.
      dynamic "env" {
        for_each = var.env_secrets
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      # Plain (non-secret) env vars. AZURE_CLIENT_ID is injected automatically so
      # DefaultAzureCredential binds THIS user-assigned identity for Key Vault.
      dynamic "env" {
        for_each = merge(var.env_plain, {
          AZURE_CLIENT_ID = azurerm_user_assigned_identity.this.client_id
        })
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }

  ingress {
    external_enabled = var.external_ingress
    target_port      = var.target_port
    transport        = "auto"
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  lifecycle {
    # CD (az containerapp update) owns the running IMAGE. Terraform owns config
    # (env_plain — CORS origins, connection strings, KV secret refs): do NOT ignore
    # env, or a config change (e.g. a domain switch updating CORS) never propagates
    # and the app keeps the stale value (frontend then gets a rejected origin).
    # `az containerapp update --image` preserves the TF-set env, so there's no fight.
    #
    # Do NOT ignore `secret`: Terraform owns the secret SET (names + versionless KV
    # references); CD writes only the VALUES into Key Vault (a separate step), so there is
    # no drift to ignore. Ignoring it FREEZES the set — adding a new secret wires its env
    # `secretRef` (env is not ignored) but never the matching `secret` block, so the
    # Container App update fails 400 ContainerAppSecretRefNotFound.
    ignore_changes = [
      template[0].container[0].image,
      registry,
    ]
  }

  depends_on = [
    azurerm_role_assignment.acr_pull,
    azurerm_role_assignment.kv_secrets_user,
  ]
}
