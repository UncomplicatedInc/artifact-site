# Azure deployment (UncomplicatedInc fork)

This fork deploys artifact-site to Azure Container Apps in the Uncomplicated Inc
tenant. Nothing here is part of upstream (lexmount/artifact-site): our files are
`infra/`, `.github/workflows/{azure-ci,cd,deploy-reusable}.yml` and `.gitleaks.toml`.

## Shape

| What | Name |
|---|---|
| Resource group (Prod; also holds the shared ACR + TF state) | `Artifacts-Prod-RG` |
| Container App (Next.js UI + API, :4300, **1 replica**) | `artifacts-prod-web` |
| Container Apps environment / Log Analytics | `Artifacts-Prod-CAE` / `Artifacts-Prod-LAW` |
| Key Vault (app secrets) | `artifacts-prod-kv` |
| Azure Files share `data`, mounted at `/data` (uploads) | `artifactsprodfiles` |
| ACR / Terraform state | `artifactsprodacr` / `artifactsprodtfstate` |
| CD deploy identity (OIDC, no secrets) | `Artifacts-Prod-deploy-ID` |
| **Database**: shared server, managed in [Uncomplicated-SharedInfra](https://github.com/UncomplicatedInc/Uncomplicated-SharedInfra) | `uncomplicatedtools-pg` / db `artifact_hub` |

**One replica** because uploads use the local storage driver on `/data`; upstream
supports multiple replicas only with S3-compatible storage (DEPLOY.md).

## Configuration — GitHub → Azure (never baked into the image)

Set on the **Prod** environment (Settings → Environments → Prod), or at repo level:

| Name | Kind | Becomes |
|---|---|---|
| `WEB_DOMAIN` | variable | custom domain (Cloudflare A + managed cert) **and** `ARTIFACT_PUBLIC_URL=https://<domain>` |
| `GOOGLE_CLIENT_ID` | variable | `ARTIFACT_OIDC_CLIENT_ID` (issuer is Google) |
| `GOOGLE_CLIENT_SECRET` | **secret** | Key Vault `artifact-oidc-client-secret` → `ARTIFACT_OIDC_CLIENT_SECRET` |
| `ARTIFACT_ADMIN_EMAILS` | variable | `ARTIFACT_ADMIN_EMAILS` (comma-separated) |
| `CLOUDFLARE_ZONE_ID` | variable | zone for `WEB_DOMAIN` |
| `CLOUDFLARE_API_TOKEN` | **secret** | Terraform only; token scoped to Zone → DNS → Edit on that zone |
| `SHARED_PG_SUBSCRIPTION_ID` | variable, optional | only if `UncomplicatedTools-RG` is in a different subscription |

`ARTIFACT_CREATE_POLICY=login` and `ARTIFACT_DEFAULT_VISIBILITY=private` come from
`infra/terraform/envs/prod/terraform.tfvars`. The database URL is read from the shared
tools Key Vault by Terraform and copied into `artifacts-prod-kv`.

All of these are **runtime** settings (the app reads them from the environment at
startup), so a change takes effect on the next deploy (CD → Run workflow, or any
push to `main`) — no code change.

## First-time setup (order matters — two repos)

1. **This repo — Azure + GitHub bootstrap** (`az login --tenant <Uncomplicated Inc>`, `gh auth login`):
   ```powershell
   ./infra/bootstrap.ps1 -ProjectCode Artifacts -Environment prod -GitHubRepo UncomplicatedInc/artifact-site
   ```
   Creates the RG, shared ACR, state account, deploy identity + federated credentials,
   the GitHub `Prod` environment and its Azure variables, and branch protection on
   `main` (required check `ci-status`). Then get the deploy identity's principal id:
   ```powershell
   az identity show -n Artifacts-Prod-deploy-ID -g Artifacts-Prod-RG --query principalId -o tsv
   ```
2. **Uncomplicated-SharedInfra** — put that id in `projects.artifacts.reader_principal_ids`
   and apply (see that repo's README). This creates the server (first time), the
   `artifact_hub` role + database and secret `pg-artifacts-url`.
3. **Google Cloud console** — on the OAuth client, add the redirect URI
   `https://<WEB_DOMAIN>/api/auth/callback`.
4. **GitHub** — set the variables and secrets in the table above.
5. **Prod approval** — add required reviewers to the `Prod` environment.
6. **Ship** — merge to `main`. *Azure CI* runs, then *CD* builds the image, applies
   Terraform, deploys, waits for the new revision to be healthy, and smoke-tests it.

## Day to day

- **Deploy**: merge to `main` (approve the Prod deployment), or *Actions → CD → Run workflow*.
- **Sync with upstream**: `main` is protected, so bring upstream in through a PR:
  ```powershell
  git fetch upstream; git switch -c sync/upstream origin/main; git merge upstream/main
  git push -u origin sync/upstream   # open a PR into main
  ```
  For PRs **to upstream**, branch from `upstream/main` so none of our deploy files ride along.
- **Rotate the Google secret**: update `GOOGLE_CLIENT_SECRET`, then run CD — every
  deploy creates a new revision, which re-reads Key Vault.
- **Logs**: `az containerapp logs show -n artifacts-prod-web -g Artifacts-Prod-RG --follow`
