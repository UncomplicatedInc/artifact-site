variable "cae_name" {
  type        = string
  description = "Container App Environment name."
}

variable "law_name" {
  type        = string
  description = "Log Analytics workspace name."
}

variable "resource_group_name" {
  type = string
}

variable "location" {
  type    = string
  default = "centralus"
}

variable "log_retention_in_days" {
  type    = number
  default = 30
}

variable "tags" {
  type    = map(string)
  default = {}
}
