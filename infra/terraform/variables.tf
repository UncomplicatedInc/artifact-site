# variables.tf — the SHARED CONTRACT. These names are referenced by the CD
# workflow (deploy-reusable.yml) and bootstrap.ps1; keep them in sync.
# Per-environment values live in envs/<env>/terraform.tfvars; per-deploy values
# (subscription, ACR, image, GitHub-managed app config) arrive as -var from CD.
#
# artifact-site deviation from the house template: ONE container app (the Next.js
# server serves UI + API on port 4300), so there are no api_* variables.

variable "project_code" {
  type        = string
  description = "Short PascalCase project code, e.g. Artifacts. Drives all resource names."
  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9]{1,11}$", var.project_code))
    error_message = "project_code must start with a letter and be 2-12 alphanumeric chars (keeps generated names under Azure caps)."
  }
}

variable "environment" {
  type        = string
  description = "Environment: dev | stage | prod."
  validation {
    condition     = contains(["dev", "stage", "prod"], var.environment)
    error_message = "environment must be one of dev, stage, prod."
  }
}

variable "location" {
  type        = string
  description = "Azure region."
  default     = "centralus"
}

variable "subscription_id" {
  type        = string
  description = "Target subscription (within the chosen tenant/entity)."
}

variable "tenant_id" {
  type        = string
  description = "Entra tenant (entity) the subscription belongs to."
}

# --- Shared resources (created by bootstrap in the Prod RG, consumed as data) ---

variable "shared_acr_name" {
  type        = string
  description = "Name of the shared ACR in the Prod RG, e.g. artifactsprodacr."
}

variable "shared_acr_resource_group" {
  type        = string
  description = "The Prod resource group that holds the shared ACR + TF state, e.g. Artifacts-Prod-RG."
}

variable "deploy_identity_object_id" {
  type        = string
  description = <<-EOT
    Principal (object) id of the deploy managed identity — DEPLOY_IDENTITY_OBJECT_ID.
    Granted Key Vault Secrets Officer so CD can sync secrets. Passed explicitly
    (not data.azurerm_client_config) so a human running apply locally doesn't
    revoke CD's access.
  EOT
}

# --- Container image (CD owns the real image; TF only sets the first one) ---

variable "web_image" {
  type        = string
  description = "App image ref. Defaults to a public placeholder; CD updates the real image."
  default     = "mcr.microsoft.com/k8se/quickstart:latest"
}

# --- Sizing ---

variable "web_cpu" {
  type    = number
  default = 1.0
}

variable "web_memory" {
  type    = string
  default = "2Gi"
}

variable "web_target_port" {
  type        = number
  description = "artifact-site listens on 4300 (Dockerfile EXPOSE / PORT)."
  default     = 4300
}

variable "health_path" {
  type        = string
  description = "Probe path; matches the Dockerfile HEALTHCHECK."
  default     = "/api/auth/me"
}

# --- Custom domain (Cloudflare, A-record + managed cert) ---

variable "web_domain" {
  type        = string
  description = "Public FQDN, e.g. artifacts.example.com. Also drives ARTIFACT_PUBLIC_URL. From the WEB_DOMAIN GitHub variable."
  default     = ""
}

variable "cloudflare_api_token" {
  type        = string
  description = "Cloudflare token (Zone.DNS:Edit) — only needed with a custom domain. From TF_VAR_cloudflare_api_token (a GitHub secret)."
  sensitive   = true
  default     = ""
}

variable "cloudflare_zone_id" {
  type        = string
  description = "Cloudflare zone id for the domain. Only needed with a custom domain."
  default     = ""
}

# --- Database: shared UncomplicatedTools Postgres (managed in uncomplicated-infra) ---

variable "shared_pg_subscription_id" {
  type        = string
  description = "Subscription of UncomplicatedTools-RG. Empty = same as subscription_id. From the SHARED_PG_SUBSCRIPTION_ID GitHub variable."
  default     = ""
}

variable "shared_pg_resource_group" {
  type        = string
  description = "Resource group of the shared Postgres server and tools Key Vault."
  default     = "UncomplicatedTools-RG"
}

variable "shared_pg_key_vault_name" {
  type        = string
  description = "Tools Key Vault holding each project's Postgres connection URL."
  default     = "uncomplicatedtools-kv"
}

variable "shared_pg_secret_name" {
  type        = string
  description = "Secret in the tools Key Vault with this project's libpq URL."
  default     = "pg-artifacts-url"
}

# --- Uploaded files (Azure Files share mounted at /data) ---

variable "file_share_quota_gb" {
  type    = number
  default = 100
}

variable "storage_replication_type" {
  type    = string
  default = "LRS"
}

# --- App configuration (GitHub variables -> plain container env) ---

variable "oidc_issuer" {
  type    = string
  default = "https://accounts.google.com"
}

variable "oidc_client_id" {
  type        = string
  description = "Google OAuth client id (GOOGLE_CLIENT_ID GitHub variable). Not a secret."
  default     = ""
}

variable "admin_emails" {
  type        = string
  description = "Comma-separated ARTIFACT_ADMIN_EMAILS (ARTIFACT_ADMIN_EMAILS GitHub variable)."
  default     = ""
}

variable "create_policy" {
  type        = string
  description = "ARTIFACT_CREATE_POLICY: open | login | token."
  default     = "login"
  validation {
    condition     = contains(["open", "login", "token"], var.create_policy)
    error_message = "create_policy must be open, login or token."
  }
}

variable "default_visibility" {
  type    = string
  default = "private"
}

variable "app_config" {
  type        = map(string)
  description = "Extra non-secret env vars for the app (merged last; overrides the defaults above)."
  default     = {}
}

variable "tags" {
  type    = map(string)
  default = {}
}
