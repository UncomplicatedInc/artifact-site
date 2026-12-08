variable "name" {
  type        = string
  description = "Storage account name (lowercase, no dashes, <=24)."
}

variable "resource_group_name" {
  type = string
}

variable "location" {
  type    = string
  default = "centralus"
}

variable "replication_type" {
  type    = string
  default = "LRS"
}

variable "file_share_name" {
  type        = string
  description = "Azure Files share to create. Empty = no share."
  default     = ""
}

variable "file_share_quota_gb" {
  type    = number
  default = 100
}

variable "share_soft_delete_days" {
  type    = number
  default = 14
}

variable "tags" {
  type    = map(string)
  default = {}
}
