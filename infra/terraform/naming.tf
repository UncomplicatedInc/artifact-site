# naming.tf — single source of truth for resource names (see the devops skill's
# references/naming.md). Display-form names keep PascalCase + dashes; resources
# that disallow dashes or require lowercase get a lowercased, dash-stripped form.
# All names are clamped to their Azure cap. bootstrap.ps1 and deploy-reusable.yml
# derive the same names; keep the three in lockstep.

locals {
  code      = var.project_code
  code_low  = lower(var.project_code)
  env       = var.environment # dev | stage | prod
  env_title = { dev = "Dev", stage = "Stage", prod = "Prod" }[var.environment]

  names = {
    # Display-form (dashes + PascalCase allowed)
    resource_group = "${local.code}-${local.env_title}-RG"
    cae            = substr("${local.code}-${local.env_title}-CAE", 0, 32)
    law            = substr("${local.code}-${local.env_title}-LAW", 0, 63)
    web_identity   = substr("${local.code}-${local.env_title}-web-ID", 0, 128)

    # Lowercase (Container Apps must be lowercase; KV hostnames too)
    web_app   = substr(lower("${local.code}-${local.env}-web"), 0, 32)
    key_vault = substr(lower("${local.code}-${local.env}-kv"), 0, 24)

    # Lowercase + no dashes (storage). Holds the /data Azure Files share.
    app_storage = substr(lower(replace("${local.code}${local.env}files", "-", "")), 0, 24)
  }

  # Image repository in the shared ACR.
  web_image_repo = "${local.code_low}-web"

  common_tags = merge({
    project     = local.code
    environment = local.env
    managed_by  = "terraform"
  }, var.tags)
}
