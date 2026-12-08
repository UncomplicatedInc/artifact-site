# Local reference only — CD passes these with -backend-config from the
# bootstrap-set GitHub vars (TF_STATE_RG / TF_STATE_ACCOUNT). Must match them.
resource_group_name  = "Artifacts-Prod-RG"
storage_account_name = "artifactsprodtfstate"
container_name       = "tfstate"
key                  = "prod.tfstate"
use_oidc             = true
use_azuread_auth     = true
