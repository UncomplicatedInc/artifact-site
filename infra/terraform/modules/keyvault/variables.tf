variable "name" {
  type        = string
  description = "Key Vault name (lowercase, <=24)."
}

variable "resource_group_name" {
  type = string
}

variable "location" {
  type    = string
  default = "centralus"
}

variable "tenant_id" {
  type = string
}

variable "purge_protection" {
  type        = bool
  description = "Enable purge protection (true in prod; false in lower envs for easy teardown)."
  default     = false
}

variable "soft_delete_retention_days" {
  type    = number
  default = 7
}

variable "officer_principal_ids" {
  type        = list(string)
  description = "Object ids granted Key Vault Secrets Officer (the deploy SP, so CD can write secrets)."
  default     = []
}

variable "app_secrets" {
  type        = map(string)
  description = "Secret name => seed value (names + 'unset' placeholders only — NOT real secrets, so not sensitive; CD syncs real values from GitHub). Used as for_each keys."
  default     = {}
}

variable "tags" {
  type    = map(string)
  default = {}
}
