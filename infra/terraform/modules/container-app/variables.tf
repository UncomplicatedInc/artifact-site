variable "name" {
  type        = string
  description = "Container App name (lowercase, <=32)."
}

variable "identity_name" {
  type        = string
  description = "User-assigned identity name for this app."
}

variable "resource_group_name" {
  type = string
}

variable "location" {
  type    = string
  default = "centralus"
}

variable "container_app_environment_id" {
  type = string
}

variable "image" {
  type        = string
  description = "Image ref. Default placeholder; CD owns the real image (ignore_changes)."
  default     = "mcr.microsoft.com/k8se/quickstart:latest"
}

variable "target_port" {
  type    = number
  default = 8080
}

variable "external_ingress" {
  type    = bool
  default = true
}

variable "cpu" {
  type    = number
  default = 0.5
}

variable "memory" {
  type    = string
  default = "1Gi"
}

variable "min_replicas" {
  type    = number
  default = 1
}

variable "max_replicas" {
  type    = number
  default = 3
}

# --- ACR (pull via managed identity, no admin creds) ---
variable "acr_id" {
  type        = string
  description = "Resource id of the shared ACR (scope for the AcrPull role)."
}

variable "acr_login_server" {
  type = string
}

# --- Key Vault (runtime secrets via MI) ---
variable "key_vault_id" {
  type        = string
  description = "Key Vault id (scope for the Key Vault Secrets User role)."
}

variable "secret_refs" {
  type        = map(string)
  description = "Map of container-secret-name => versionless Key Vault secret id. Bound to the app via its identity."
  default     = {}
}

variable "env_secrets" {
  type        = map(string)
  description = "Map of ENV_VAR_NAME => container-secret-name (from secret_refs)."
  default     = {}
}

variable "env_plain" {
  type        = map(string)
  description = "Map of ENV_VAR_NAME => plain (non-secret) value."
  default     = {}
}

variable "health_path" {
  type        = string
  description = "HTTP path for startup/liveness/readiness probes. Empty = platform default TCP probes."
  default     = ""
}

variable "startup_failure_threshold" {
  type        = number
  description = "Startup probe failures (10s apart) before the replica is restarted."
  default     = 30
}

variable "volumes" {
  type = map(object({
    storage_name  = string           # azurerm_container_app_environment_storage name
    mount_path    = string           # path inside the container
    mount_options = optional(string) # SMB mount options, e.g. uid=1001,gid=1001
  }))
  description = "Azure Files volumes keyed by volume name."
  default     = {}
}

variable "tags" {
  type    = map(string)
  default = {}
}
