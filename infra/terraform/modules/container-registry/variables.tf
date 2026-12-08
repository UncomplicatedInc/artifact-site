variable "name" {
  type        = string
  description = "Shared ACR name, e.g. gp360prodacr."
}

variable "resource_group_name" {
  type        = string
  description = "The Prod RG that holds the shared ACR."
}

variable "create" {
  type        = bool
  description = "Normally false — the ACR is created by bootstrap.ps1. Set true only for a first-time prod bootstrap via Terraform."
  default     = false
}

variable "location" {
  type    = string
  default = "centralus"
}

variable "tags" {
  type    = map(string)
  default = {}
}
