#Requires -Version 7.0
<#
.SYNOPSIS
    Bootstraps Azure + GitHub for the team's standard OIDC-keyless CI/CD.

.DESCRIPTION
    Creates (idempotently) everything a project needs before its first deploy:
      * the shared Prod resource group holding the shared ACR + Terraform-state
        storage account + tfstate container,
      * a per-environment resource group,
      * a per-environment user-assigned MANAGED IDENTITY (no client secret —
        OIDC only) with the right roles and federated credentials. Deliberately
        not an app registration: a managed identity is an ARM resource, so
        bootstrap needs no Entra directory permissions and Terraform can name the
        identity as the SQL AAD administrator,
      * the GitHub repo configuration (Environments, variables, secrets,
        branch protection) and the OIDC subject-claim template fix.

    It asks which Azure TENANT first, then which SUBSCRIPTION (entities now use
    separate tenants). It REMEMBERS prior selections in a gitignored JSON state
    cache so you never have to look values up again, and it is safe to re-run.

.PARAMETER ProjectCode
    Short PascalCase project code, e.g. Gp360. Drives all resource names.

.PARAMETER Tenant
    Azure AD tenant id or domain. If omitted you are shown a picker.

.PARAMETER Subscription
    Azure subscription id or name (within the chosen tenant). Picker if omitted.

.PARAMETER Region
    Azure region. Default: centralus.

.PARAMETER Environment
    Environment to provision: dev | stage | prod. Auto-suggests the next one
    based on what the state cache shows already exists.

.PARAMETER GitHubRepo
    owner/repo. Auto-detected from the git remote / gh if omitted.

.PARAMETER NonInteractive
    Never prompt; every required value must come from a param or the state file.

.PARAMETER SkipGitHub
    Do only the Azure side; skip all GitHub configuration.

.PARAMETER AutoApprove
    Skip the final confirmation gate.

.EXAMPLE
    ./bootstrap.ps1 -ProjectCode Gp360 -Environment dev

.EXAMPLE
    ./bootstrap.ps1            # fully interactive, remembers last run

.NOTES
    Exit codes: 0 success | 2 missing prerequisite | 3 user declined | 4 failure.
    Requires: PowerShell 7+, az, gh, terraform (>= 1.10) on PATH.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$ProjectCode,
    [string]$Tenant,
    [string]$Subscription,
    [string]$Region = 'centralus',
    [ValidateSet('dev', 'stage', 'prod')]
    [string]$Environment,
    [string]$GitHubRepo,
    [switch]$NonInteractive,
    [switch]$SkipGitHub,
    [switch]$AutoApprove
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
$SchemaVersion = 2
$StateFile     = Join-Path $PSScriptRoot 'bootstrap.state.json'
$Issuer        = 'https://token.actions.githubusercontent.com'
$Audience      = 'api://AzureADTokenExchange'

# Built-in role definition ids (stable across tenants)
$Role = @{
    Contributor               = 'b24988ac-6180-42a0-ab88-20f7382dd24c'
    UserAccessAdministrator   = '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9'
    StorageBlobDataContributor= 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
    AcrPush                   = '8311e382-0749-4cb8-b61a-304f252e45ec'
    AcrPull                   = '7f951dda-4ed3-4680-a7ca-43fe172d538d'
    KeyVaultSecretsUser       = '4633458b-17de-408a-b874-0445c86b69e6'
    KeyVaultSecretsOfficer    = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
    RbacAdministrator         = 'f58310d9-a9f6-439a-9e8d-f62e7b41a168'
    Reader                    = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'
}

# Env -> branch / GitHub environment name
$EnvMap = @{
    dev   = @{ Branch = 'dev';   GhEnv = 'Dev'   }
    stage = @{ Branch = 'stage'; GhEnv = 'Stage' }
    prod  = @{ Branch = 'main';  GhEnv = 'Prod'  }
}

# ---------------------------------------------------------------------------
# Output helpers
# ---------------------------------------------------------------------------
function Write-Step([string]$m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Write-Ok  ([string]$m) { Write-Host "  [ok]   $m" -ForegroundColor Green }
function Write-Skip([string]$m) { Write-Host "  [skip] $m" -ForegroundColor DarkGray }
function Write-Warn2([string]$m){ Write-Host "  [warn] $m" -ForegroundColor Yellow }
function Write-Err ([string]$m) { Write-Host "  [err]  $m" -ForegroundColor Red }

function Fail([string]$m, [int]$code = 4) { Write-Err $m; exit $code }

# ---------------------------------------------------------------------------
# Robust CLI wrappers
#   az is az.cmd on Windows: its WARNINGs go to stderr and can corrupt JSON if
#   merged with stdout, and unquoted () in JMESPath gets mangled by cmd.exe.
#   So we keep stderr separate, fail on non-zero exit, and count results in
#   PowerShell rather than via `length(@)`.
# ---------------------------------------------------------------------------
# NOTE: these are deliberately SIMPLE functions (no param block / no [CmdletBinding]).
# An advanced function gains the common parameters (-OutVariable/-OutBuffer/...), which
# makes a forwarded `-o` ambiguous ("parameter name 'o' is ambiguous"). Using the
# automatic $args means every token — including `-o json` — passes straight through to az.
function Invoke-Az {
    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $out = & az @args 2> $errFile
        if ($LASTEXITCODE -ne 0) {
            $errText = (Get-Content $errFile -Raw)
            throw "az $($args -join ' ') failed ($LASTEXITCODE): $errText"
        }
        return $out
    }
    finally { Remove-Item $errFile -ErrorAction SilentlyContinue }
}

function Invoke-AzJson {
    $json = Invoke-Az @args -o json
    if ([string]::IsNullOrWhiteSpace($json)) { return $null }
    return $json | ConvertFrom-Json
}

# az may return $null / a single object / an array. Normalize to an array.
# Return with the unary comma so PowerShell does NOT unroll the array on output —
# otherwise an empty result becomes $null at the call site and `$x.Count` throws
# "property 'Count' cannot be found" under Set-StrictMode -Version Latest.
function ConvertTo-Array($v) {
    if ($null -eq $v) { return , @() }
    if ($v -is [System.Array]) { return , $v }
    return , @($v)
}

# Simple function (NOT advanced): an advanced function's `$StdIn` param is implicitly
# positional and would swallow the FIRST gh arg (e.g. 'api'/'variable' → "unknown command").
# Pull an optional `-StdIn <value>` out of the automatic $args ourselves, forward the rest.
function Invoke-Gh {
    $ghArgs = @()
    $stdin = $null
    for ($i = 0; $i -lt $args.Count; $i++) {
        if ($args[$i] -eq '-StdIn') { $stdin = $args[$i + 1]; $i++ }
        else { $ghArgs += $args[$i] }
    }
    if ($stdin) { $out = $stdin | & gh @ghArgs }
    else { $out = & gh @ghArgs }
    if ($LASTEXITCODE -ne 0) { throw "gh $($ghArgs -join ' ') failed ($LASTEXITCODE)" }
    return $out
}

# ---------------------------------------------------------------------------
# State cache (remember prior selections)
# ---------------------------------------------------------------------------
# Deep-convert a parsed-JSON object to a plain [hashtable]. We do NOT use
# `ConvertFrom-Json -AsHashtable`: its return type varies by PowerShell version
# (regular hashtable vs OrderedHashtable) and that drove inconsistent member/index
# behavior under StrictMode. Building our own [hashtable] makes the type
# deterministic on every PS version (incl. 5.1).
function ConvertTo-HashtableDeep($obj) {
    if ($null -eq $obj) { return $null }
    if ($obj -is [System.Collections.IDictionary]) {
        $h = @{}
        foreach ($k in @($obj.Keys)) { $h[[string]$k] = ConvertTo-HashtableDeep $obj[$k] }
        return $h
    }
    if ($obj -is [System.Management.Automation.PSCustomObject]) {
        $h = @{}
        foreach ($p in $obj.PSObject.Properties) { $h[$p.Name] = ConvertTo-HashtableDeep $p.Value }
        return $h
    }
    return $obj
}

function Read-State {
    $default = @{ schemaVersion = $SchemaVersion; shared = @{}; servicePrincipal = @{}; envs = @{} }
    if (Test-Path $StateFile) {
        try {
            $obj = ConvertTo-HashtableDeep ((Get-Content $StateFile -Raw) | ConvertFrom-Json)
            if ($obj -is [hashtable]) {
                # Guarantee the nested dictionaries exist (downstream writes assume them).
                foreach ($k in 'shared', 'servicePrincipal', 'envs') {
                    if (-not $obj.ContainsKey($k) -or $obj[$k] -isnot [hashtable]) { $obj[$k] = @{} }
                }
                return $obj
            }
        }
        catch { Write-Warn2 "state file unreadable, starting fresh: $_" }
    }
    return $default
}

function Write-StateFile($state) {
    $state['schemaVersion'] = $SchemaVersion
    # NEVER persist secrets — only ids/names live here.
    $state | ConvertTo-Json -Depth 32 | Set-Content -Path $StateFile -Encoding utf8
}

$script:State = Read-State
function Save-Checkpoint { Write-StateFile $script:State }

# Resolve a value: explicit param > state file > live context > prompt(default).
function Resolve-Input {
    param(
        [string]$Name,
        [string]$ParamValue,
        [string]$StatePath,         # dotted path into $script:State, e.g. 'region'
        [scriptblock]$LiveDefault,  # optional: () => string from az/gh
        [string]$Hardcoded,
        [switch]$Required
    )
    if ($ParamValue) { Write-Ok "$Name = $ParamValue (param)"; return $ParamValue }

    $fromState = $null
    if ($StatePath) {
        $node = $script:State
        $ok = $true
        foreach ($seg in $StatePath.Split('.')) {
            if ($node -is [hashtable] -and $node.ContainsKey($seg)) { $node = $node[$seg] }
            else { $ok = $false; break }
        }
        if ($ok -and $node) { $fromState = [string]$node }
    }

    $live = $null
    if ($LiveDefault) { try { $live = [string](& $LiveDefault) } catch { $live = $null } }

    $default = if ($fromState) { $fromState } elseif ($live) { $live } else { $Hardcoded }
    $source  = if ($fromState) { 'state' } elseif ($live) { 'az' } else { 'default' }

    if ($NonInteractive) {
        if (-not $default -and $Required) { Fail "Missing required value '$Name' in -NonInteractive mode." 2 }
        Write-Ok "$Name = $default ($source)"
        return $default
    }

    $prompt = if ($default) { "$Name [$default] ($source)" } else { "$Name (required)" }
    $answer = Read-Host $prompt
    if ([string]::IsNullOrWhiteSpace($answer)) { $answer = $default }
    if (-not $answer -and $Required) { Fail "Value '$Name' is required." 3 }
    return $answer
}

# ---------------------------------------------------------------------------
# Naming (mirrors references/naming.md). Auto-truncates with a warning.
# ---------------------------------------------------------------------------
function Limit-Name([string]$name, [int]$cap, [string]$what) {
    if ($name.Length -le $cap) { return $name }
    $trunc = $name.Substring(0, $cap)
    Write-Warn2 "name '$name' exceeds $cap chars for $what; truncated to '$trunc'."
    return $trunc
}
function Get-ResourceName {
    param([string]$Code, [string]$Env, [string]$Resource, [switch]$Lower, [switch]$NoDash, [int]$Cap = 0)
    $envToken = if ($Lower) { $Env.ToLower() } else { (Get-Culture).TextInfo.ToTitleCase($Env) }
    $name = "$Code-$envToken-$Resource"
    if ($Lower)  { $name = $name.ToLower() }
    if ($NoDash) { $name = $name -replace '-', '' }
    if ($Cap -gt 0) { $name = Limit-Name $name $Cap $Resource }
    return $name
}

# ---------------------------------------------------------------------------
# Role assignment with ARM-REST fallback
# ---------------------------------------------------------------------------
function New-RoleAssignmentSafe {
    # $Condition: optional ABAC condition (version 2.0), e.g. limiting which roles a
    # Role Based Access Control Administrator may hand out.
    param([string]$PrincipalId, [string]$RoleId, [string]$Scope, [string]$Desc, [string]$Condition = '')
    # idempotent: skip if already present
    $existing = ConvertTo-Array (Invoke-AzJson role assignment list `
        --assignee $PrincipalId --role $RoleId --scope $Scope)
    if ($existing.Count -gt 0) { Write-Skip "role $Desc already assigned"; return }

    if (-not $PSCmdlet.ShouldProcess($Scope, "assign role $Desc")) { return }

    $condArgs = if ($Condition) { @('--condition', $Condition, '--condition-version', '2.0') } else { @() }

    # Directory replication can lag: retry on PrincipalNotFound.
    for ($i = 1; $i -le 8; $i++) {
        try {
            Invoke-Az role assignment create --assignee-object-id $PrincipalId `
                --assignee-principal-type ServicePrincipal `
                --role $RoleId --scope $Scope @condArgs | Out-Null
            Write-Ok "assigned role $Desc"; return
        }
        catch {
            # Entra reports an unreplicated principal several different ways;
            # matching only PrincipalNotFound lets the others fall through to
            # `throw` and abort bootstrap half-finished.
            if ($_ -match 'PrincipalNotFound|does not exist in the directory|Principal .* not found|BadRequest' -and $i -lt 8) {
                Write-Warn2 "principal not yet replicated, retry $i/8..."; Start-Sleep 15; continue
            }
            if ($_ -match 'MissingSubscription') {
                # Some tenants choke on `az role assignment create`; use ARM REST.
                Write-Warn2 "falling back to ARM REST for role $Desc"
                $guid = [guid]::NewGuid().ToString()
                $props = @{
                    roleDefinitionId = "$Scope/providers/Microsoft.Authorization/roleDefinitions/$RoleId"
                    principalId = $PrincipalId; principalType = 'ServicePrincipal' }
                if ($Condition) { $props.condition = $Condition; $props.conditionVersion = '2.0' }
                $body = @{ properties = $props } | ConvertTo-Json -Compress
                $uri = "$Scope/providers/Microsoft.Authorization/roleAssignments/$guid?api-version=2022-04-01"
                $tmp = [System.IO.Path]::GetTempFileName()
                Set-Content $tmp $body
                Invoke-Az rest --method put --url $uri --body "@$tmp" | Out-Null
                Remove-Item $tmp -ErrorAction SilentlyContinue
                Write-Ok "assigned role $Desc (ARM REST)"; return
            }
            throw
        }
    }
}

# ===========================================================================
# 1. Prerequisites
# ===========================================================================
Write-Step 'Checking prerequisites'
foreach ($tool in 'az', 'gh', 'terraform') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "'$tool' not found on PATH." 2 }
}
$tfVer = (& terraform version -json | ConvertFrom-Json).terraform_version
if ([version]$tfVer -lt [version]'1.10.0') { Fail "terraform >= 1.10 required (found $tfVer)." 2 }
try { Invoke-Az account show | Out-Null } catch { Fail "Not logged in to Azure. Run 'az login'." 2 }
if (-not $SkipGitHub) {
    & gh auth status 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "Not authenticated to GitHub. Run 'gh auth login'." 2 }
}
Write-Ok 'az, gh, terraform present and authenticated'

# ===========================================================================
# 2. Resolve inputs (TENANT first, then SUBSCRIPTION)
# ===========================================================================
Write-Step 'Selecting tenant and subscription'

# --- Tenant (show display names; accept an index OR a full id) ---
$tenantIndex = @{}
if (-not $Tenant -and -not $NonInteractive) {
    # Tenant display names come from the management 'tenants' endpoint (az account list
    # only has SUBSCRIPTION names). Fall back to subscription-derived ids if it's blocked.
    $tenants = ConvertTo-Array (Invoke-AzJson rest --method get `
            --url "https://management.azure.com/tenants?api-version=2022-12-01" `
            --query "value[].{id:tenantId,name:displayName,domain:defaultDomain}")
    if ($tenants.Count -eq 0) {
        $tenants = ConvertTo-Array (Invoke-AzJson account list --query "[].{id:tenantId,name:name,domain:tenantId}" --all) |
            Sort-Object id -Unique
    }
    if ($tenants.Count -gt 0) {
        Write-Host 'Available tenants:'
        for ($i = 0; $i -lt $tenants.Count; $i++) {
            $t = $tenants[$i]
            $label = if ($t.name) { $t.name } elseif ($t.domain) { $t.domain } else { '(no display name)' }
            $tenantIndex["$i"] = $t.id
            Write-Host ("  [{0}] {1}  {2}" -f $i, $t.id, $label)
        }
    }
}
$Tenant = Resolve-Input -Name 'Tenant (number or id)' -ParamValue $Tenant -StatePath 'tenantId' `
    -LiveDefault { (Invoke-AzJson account show).tenantId } -Required
if ($tenantIndex.ContainsKey($Tenant)) { $Tenant = $tenantIndex[$Tenant] } # map an index to its id
Invoke-Az account set --subscription (Invoke-AzJson account show).id 2>$null | Out-Null

# --- Subscription (within tenant) ---
$subIndex = @{}
if (-not $Subscription -and -not $NonInteractive) {
    $subs = ConvertTo-Array (Invoke-AzJson account list `
            --query "[?tenantId=='$Tenant'].{id:id,name:name}")
    Write-Host 'Subscriptions in tenant:'
    for ($i = 0; $i -lt $subs.Count; $i++) {
        $subIndex["$i"] = $subs[$i].id
        Write-Host ("  [{0}] {1}  ({2})" -f $i, $subs[$i].name, $subs[$i].id)
    }
}
$Subscription = Resolve-Input -Name 'Subscription (number or id)' -ParamValue $Subscription -StatePath 'subscriptionId' `
    -LiveDefault { (Invoke-AzJson account show).id } -Required
if ($subIndex.ContainsKey($Subscription)) { $Subscription = $subIndex[$Subscription] } # map an index to its id
Invoke-Az account set --subscription $Subscription | Out-Null
$SubId = (Invoke-AzJson account show).id

# --- Project / region / repo ---
$ProjectCode = Resolve-Input -Name 'ProjectCode' -ParamValue $ProjectCode -StatePath 'projectCode' -Required

# ProjectCode drives EVERY resource name, and a wrong one fails silently: the run
# reports all-green while building a complete parallel estate the repo's workflows
# never look at. Two checks, both cheap, because the alternative is discovering it
# at the first deploy as "resource group not found".

# 1) Same cap Terraform enforces on var.project_code. Bootstrap accepting a code
#    Terraform will later reject just moves the failure somewhere less obvious.
if ($ProjectCode -notmatch '^[A-Za-z][A-Za-z0-9]{1,11}$') {
    Fail ("ProjectCode '$ProjectCode' is invalid: must start with a letter and be 2-12 " +
          "alphanumeric characters (this is the same rule Terraform's var.project_code " +
          "enforces, and it keeps generated names under Azure's caps). " +
          "Typing the REPOSITORY name here is the usual mistake.") 2
}

# 2) Cross-check against what the project's deploy workflow hardcodes. The repo is
#    the authority — it is what will look for these resources.
$deployWf = Join-Path $PSScriptRoot '../.github/workflows/deploy-reusable.yml'
if (Test-Path $deployWf) {
    $wfCode = (Select-String -Path $deployWf -Pattern '^\s*PROJECT_CODE_PASCAL:\s*(\S+)' |
        Select-Object -First 1).Matches.Groups[1].Value
    if ($wfCode -and $wfCode -ne $ProjectCode) {
        Write-Warn2 "ProjectCode '$ProjectCode' does not match PROJECT_CODE_PASCAL '$wfCode' in deploy-reusable.yml."
        Write-Warn2 "  The workflow computes resource-group names from ITS value, so a deploy would"
        Write-Warn2 "  look for '$wfCode-<Env>-RG' while this run creates '$ProjectCode-<Env>-RG'."
        if (-not $AutoApprove -and -not $NonInteractive) {
            $ans = Read-Host "  Continue with '$ProjectCode' anyway? (y/N)"
            if ($ans -notmatch '^[Yy]') { Fail 'Aborted: fix the ProjectCode or the workflow so they agree.' 3 }
        }
    }
}
$Region      = Resolve-Input -Name 'Region' -ParamValue $Region -StatePath 'region' -Hardcoded 'centralus' -Required
$GitHubRepo  = Resolve-Input -Name 'GitHubRepo' -ParamValue $GitHubRepo -StatePath 'githubRepo' `
    -LiveDefault { (& gh repo view --json nameWithOwner -q .nameWithOwner 2>$null) }

# --- Environment (auto-suggest next) ---
if (-not $Environment) {
    $have = @($script:State.envs.Keys)
    $suggest = if ('dev' -notin $have) { 'dev' } elseif ('stage' -notin $have) { 'stage' } else { 'prod' }
    $Environment = Resolve-Input -Name 'Environment' -StatePath '__none__' -Hardcoded $suggest -Required
}
if ($Environment -notin 'dev', 'stage', 'prod') { Fail "Environment must be dev|stage|prod." 3 }

# Persist resolved inputs immediately. Use INDEX assignment (not `.member =`): under
# Set-StrictMode, a member-write to an OrderedHashtable key (from ConvertFrom-Json
# -AsHashtable) can throw "property ... cannot be found and can be set"; index access
# works on any IDictionary across PowerShell versions.
$script:State['projectCode']    = $ProjectCode
$script:State['tenantId']       = $Tenant
$script:State['subscriptionId'] = $SubId
$script:State['region']         = $Region
$script:State['githubRepo']     = $GitHubRepo
Save-Checkpoint

# --- Derived names ---
$lc        = $ProjectCode.ToLower()
$ProdRg    = "$ProjectCode-Prod-RG"
$EnvRg     = Get-ResourceName -Code $ProjectCode -Env $Environment -Resource 'RG'
$AcrName   = Limit-Name "${lc}prodacr" 50 'ACR'
$TfAccount = Limit-Name "${lc}prodtfstate" 24 'tfstate storage'
$DeployIdName = Get-ResourceName -Code $ProjectCode -Env $Environment -Resource 'deploy-ID'
$branch    = $EnvMap[$Environment].Branch
$ghEnv     = $EnvMap[$Environment].GhEnv

# ===========================================================================
# 3. Confirm
# ===========================================================================
Write-Step 'Plan'
Write-Host @"
  Project          : $ProjectCode
  Tenant           : $Tenant
  Subscription     : $SubId
  Region           : $Region
  Environment      : $Environment  (branch '$branch', GitHub env '$ghEnv')
  GitHub repo      : $GitHubRepo
  Shared (Prod) RG : $ProdRg
    - ACR          : $AcrName
    - TF state SA  : $TfAccount  (container 'tfstate', key '$Environment.tfstate')
  Per-env RG       : $EnvRg
  Deploy identity  : $DeployIdName  (user-assigned MI, OIDC only, no secret)
"@
if (-not $AutoApprove -and -not $NonInteractive) {
    if ((Read-Host 'Proceed? (y/N)') -notmatch '^(y|yes)$') { Fail 'Declined.' 3 }
}

# ===========================================================================
# 3b. Register resource providers (a fresh subscription has none registered, so
#     the first `az ... create` fails with MissingSubscriptionRegistration).
# ===========================================================================
Write-Step 'Registering resource providers'
$providers = @(
    'Microsoft.ContainerRegistry', # ACR
    'Microsoft.App', # Container Apps + environment
    'Microsoft.OperationalInsights', # Log Analytics
    'Microsoft.Insights', # Application Insights
    'Microsoft.KeyVault', # Key Vault
    'Microsoft.Sql', # Azure SQL (drop if the project has no SQL)
    'Microsoft.DBforPostgreSQL', # PostgreSQL (drop if the project has no Postgres)
    'Microsoft.ManagedIdentity', # user-assigned identities
    'Microsoft.Storage', # TF-state storage
    'Microsoft.Network' # Container Apps networking
)
foreach ($ns in $providers) {
    # NOTE: do NOT name this $state — PowerShell variable names are case-insensitive,
    # so at script scope $state IS $script:State and would clobber the state cache.
    $regState = (Invoke-AzJson provider show --namespace $ns --query registrationState)
    if ($regState -eq 'Registered') { Write-Skip "$ns already registered"; continue }
    if ($PSCmdlet.ShouldProcess($ns, 'register resource provider')) {
        Invoke-Az provider register --namespace $ns --wait | Out-Null
        Write-Ok "registered $ns"
    }
}

# ===========================================================================
# 4. Shared Prod RG: ACR + TF-state SA + container
# ===========================================================================
Write-Step "Shared resources in $ProdRg"
if ($PSCmdlet.ShouldProcess($ProdRg, 'create resource group')) {
    Invoke-Az group create -n $ProdRg -l $Region | Out-Null; Write-Ok "RG $ProdRg"
}

# Under -WhatIf, ShouldProcess returns false, so nothing is created and every
# later step that needs the new resource's id gets $null. Left alone that surfaces
# as "The property 'id' cannot be found on this object" — an error that reads like
# a script bug rather than the expected consequence of a preview.
#
# A preview also cannot be faked past this point: the steps that follow *read*
# Azure (role assignments scoped to the resource), and those reads fail against a
# resource that does not exist. So stop cleanly and say why.
function Stop-IfPreview {
    param([object]$Resource, [string]$What)
    if ($Resource) { return }
    if ($WhatIfPreference) {
        Write-Host ''
        Write-Host "  [preview] $What does not exist yet." -ForegroundColor Yellow
        Write-Host '  -WhatIf stops here: the remaining steps read Azure for resources this' -ForegroundColor Yellow
        Write-Host '  run would have created, and cannot be previewed against nothing.' -ForegroundColor Yellow
        Write-Host '  The plan above is what would be created. Re-run without -WhatIf.' -ForegroundColor Yellow
        exit 0
    }
    throw "$What was not created and does not exist."
}

# ACR (shared, lives in Prod RG). Capture its resource id ONCE here and reuse it for the
# AcrPush role scope below — re-querying `az acr show` later is redundant and can flake
# (transient ResourceGroupNotFound). $acrId is a full ARM id, used directly as the scope.
$acr = $null
try { $acr = Invoke-AzJson acr show -n $AcrName -g $ProdRg } catch { }
if ($acr) { Write-Skip "ACR $AcrName exists" }
elseif ($PSCmdlet.ShouldProcess($AcrName, 'create ACR')) {
    Invoke-Az acr create -n $AcrName -g $ProdRg --sku Standard --admin-enabled false | Out-Null
    Write-Ok "ACR $AcrName (admin disabled — MI AcrPull only)"
    $acr = Invoke-AzJson acr show -n $AcrName -g $ProdRg
}
Stop-IfPreview $acr "ACR $AcrName"
$acrId = $acr.id

# TF-state storage account
$sa = $null
try { $sa = Invoke-AzJson storage account show -n $TfAccount -g $ProdRg } catch { }
if ($sa) { Write-Skip "TF-state SA $TfAccount exists" }
elseif ($PSCmdlet.ShouldProcess($TfAccount, 'create TF-state storage account')) {
    Invoke-Az storage account create -n $TfAccount -g $ProdRg -l $Region `
        --sku Standard_LRS --kind StorageV2 --min-tls-version TLS1_2 `
        --allow-blob-public-access false --allow-shared-key-access false | Out-Null
    Invoke-Az storage account blob-service-properties update --account-name $TfAccount `
        --enable-versioning true --enable-delete-retention true --delete-retention-days 30 | Out-Null
    Write-Ok "TF-state SA $TfAccount (versioning + soft-delete, no shared key)"
}

# Grant CURRENT user data-plane access, wait for AAD propagation, create container.
$me = (Invoke-AzJson ad signed-in-user show).id
$saShow = $null
try { $saShow = Invoke-AzJson storage account show -n $TfAccount -g $ProdRg } catch { }
Stop-IfPreview $saShow "TF-state storage account $TfAccount"
$saId = $saShow.id
$haveBlob = ConvertTo-Array (Invoke-AzJson role assignment list --assignee $me `
    --role $Role.StorageBlobDataContributor --scope $saId)
if ($haveBlob.Count -eq 0 -and $PSCmdlet.ShouldProcess($TfAccount, 'grant current user Storage Blob Data Contributor')) {
    Invoke-Az role assignment create --assignee $me `
        --role $Role.StorageBlobDataContributor --scope $saId | Out-Null
    Write-Ok 'granted current user Blob Data Contributor; waiting 20s for AAD propagation'
    Start-Sleep 20
}
$haveContainer = $false
try { $haveContainer = [bool](Invoke-AzJson storage container show --name tfstate `
        --account-name $TfAccount --auth-mode login) } catch { }
if ($haveContainer) { Write-Skip 'tfstate container exists' }
elseif ($PSCmdlet.ShouldProcess('tfstate', 'create state container')) {
    Invoke-Az storage container create --name tfstate --account-name $TfAccount --auth-mode login | Out-Null
    Write-Ok 'tfstate container'
}

$script:State['shared'] = @{ rgName = $ProdRg; acrName = $AcrName; tfstateAccount = $TfAccount }
Save-Checkpoint

# ===========================================================================
# 5. Per-environment RG
# ===========================================================================
Write-Step "Environment resource group $EnvRg"
if ($PSCmdlet.ShouldProcess($EnvRg, 'create resource group')) {
    Invoke-Az group create -n $EnvRg -l $Region | Out-Null; Write-Ok "RG $EnvRg"
}

# ===========================================================================
# 6. Deploy identity + federated credentials (OIDC only)
# ===========================================================================
# A USER-ASSIGNED MANAGED IDENTITY, not an app registration.
#
# This is the choice the whole "no scaffolding" property hangs off. An app
# registration is a **Graph** object: creating it needs Entra directory rights,
# which an ordinary subscription Owner (or a guest) may not have, and which a
# pipeline must never be given. A user-assigned managed identity and its
# federated credentials are **ARM** resources under
# Microsoft.ManagedIdentity — covered by plain Contributor, creatable by
# Terraform, and invisible to the directory permission model entirely.
#
# The knock-on is what matters: because the deploy identity is now an ordinary
# Azure principal, Terraform can name it as the SQL AAD administrator. Nobody
# creates a group, nobody types an object id, and CD is the database
# administrator by construction.
#
# One identity PER ENVIRONMENT, living in that environment's resource group.
# GitHub Environment variables are already per-environment, so this fits without
# ceremony — and Dev's identity is a different principal from Prod's.
Write-Step "Deploy identity $DeployIdName (user-assigned MI, OIDC, no secret)"

$mi = $null
try { $mi = Invoke-AzJson identity show -n $DeployIdName -g $EnvRg } catch { }
if ($mi) { Write-Skip "identity $DeployIdName exists" }
elseif ($PSCmdlet.ShouldProcess($DeployIdName, 'create user-assigned managed identity')) {
    $mi = Invoke-AzJson identity create -n $DeployIdName -g $EnvRg -l $Region
    Write-Ok "identity $DeployIdName created"
}
Stop-IfPreview $mi "managed identity $DeployIdName"
$deployClientId = $mi.clientId
$deployObjectId = $mi.principalId

# WAIT for the principal to actually resolve in Entra before assigning roles.
#
# A fixed sleep plus the role-assignment retry budget (5x10s) is not enough: a
# freshly created user-assigned managed identity routinely takes longer than a
# minute to become usable, and when it does not, bootstrap throws AFTER creating
# the identity but BEFORE the federated credentials and the GitHub variables.
# The result is the nastiest kind of partial success — the identity exists, so a
# re-run "fixes it", and the run that failed looks like it merely needed retrying
# rather than like a defect. It also silently leaves AZURE_CLIENT_ID pointing at
# the PREVIOUS identity, so CD authenticates as something that no longer exists.
#
# Polling the actual precondition makes the first run sufficient.
if ($mi -and -not $WhatIfPreference) {
    $resolved = $false
    for ($i = 1; $i -le 30; $i++) {
        if (& az ad sp show --id $deployClientId --query id -o tsv 2>$null) { $resolved = $true; break }
        if ($i -eq 1) { Write-Host '  [wait] managed identity principal replicating in Entra...' -ForegroundColor DarkGray }
        Start-Sleep 10
    }
    if ($resolved) { Write-Ok "identity principal resolvable (waited ~$($i * 10)s)" }
    else { Fail "Managed identity $DeployIdName was created but its principal never became resolvable. Re-run in a few minutes." }
}

# Roles. Subscription-scoped Contributor + UAA matches the previous model
# deliberately: this change swaps the identity PLANE, nothing else. Narrowing to
# the environment resource group is a worthwhile follow-up, but bundling it here
# would make a failed first deploy ambiguous between the two changes.
#
# artifact-site hardening (2026-12-07, after a security review): the template's
# SUBSCRIPTION-wide Contributor + User Access Administrator let any workflow that
# obtained this identity grant itself any role on anything in the subscription —
# which here also holds the shared UncomplicatedTools-RG. Instead:
#   * Contributor                       -> this environment's RG only
#   * Role Based Access Control Admin   -> this environment's RG only, with an ABAC
#     condition: it may create/delete ONLY AcrPull / Key Vault Secrets User /
#     Key Vault Secrets Officer assignments (exactly what Terraform creates)
#   * lower envs (ACR lives in the Prod RG): Reader + the same conditioned RBAC
#     Admin on the shared ACR only, so Terraform can read it and grant AcrPull
# Cross-RG reads (the shared Postgres URL) are granted by the OWNER of that
# resource (Uncomplicated-SharedInfra), never by widening this identity.
$envRgId = Invoke-Az group show -n $EnvRg --query id -o tsv
$grantable = @($Role.AcrPull, $Role.KeyVaultSecretsUser, $Role.KeyVaultSecretsOfficer) -join ', '
$rbacCondition = "((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$grantable})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$grantable}))"

New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.Contributor -Scope $envRgId -Desc "Contributor ($EnvRg)"
New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.RbacAdministrator -Scope $envRgId -Desc "RBAC Administrator, conditioned ($EnvRg)" -Condition $rbacCondition
if ($EnvRg -ne $ProdRg) {
    New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.Reader -Scope $acrId -Desc 'Reader (shared ACR)'
    New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.RbacAdministrator -Scope $acrId -Desc 'RBAC Administrator, conditioned (shared ACR)' -Condition $rbacCondition
}
New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.StorageBlobDataContributor -Scope $saId -Desc 'Blob Data Contributor (tfstate)'
New-RoleAssignmentSafe -PrincipalId $deployObjectId -RoleId $Role.AcrPush -Scope $acrId -Desc 'AcrPush (shared ACR)'

# Federated credentials — BOTH subject shapes (ref + environment). `az identity
# federated-credential` is ARM, not Graph: no directory permission is involved.
function Add-FederatedCred([string]$name, [string]$subject) {
    $existing = ConvertTo-Array (Invoke-AzJson identity federated-credential list --identity-name $DeployIdName -g $EnvRg)
    if ($existing | Where-Object { $_.subject -eq $subject }) { Write-Skip "FIC $name exists"; return }
    if (-not $PSCmdlet.ShouldProcess($name, 'create federated credential')) { return }
    Invoke-Az identity federated-credential create --name $name --identity-name $DeployIdName -g $EnvRg `
        --issuer $Issuer --subject $subject --audiences $Audience | Out-Null
    Write-Ok "FIC $name -> $subject"
}
if ($GitHubRepo) {
    # ENVIRONMENT subjects only. A branch-ref subject (repo:...:ref:refs/heads/main)
    # would let any workflow on that branch obtain this identity WITHOUT passing the
    # GitHub Environment's required-reviewer / branch-policy gates. CD's deploy job
    # declares `environment:`, so it never presents a ref subject anyway.
    Add-FederatedCred "$ProjectCode-$Environment-env"    "repo:${GitHubRepo}:environment:$ghEnv"

    # GitHub may issue IMMUTABLE subject claims that embed the organisation and
    # repository NUMERIC ids — `repo:Org@301091480/Repo@1305965043:environment:Dev`
    # — so that renaming an org or repo neither transfers trust nor silently keeps
    # it. Which form arrives is not ours to choose, and a name-based credential
    # simply stops matching: AADSTS700213 against a federated credential that
    # reads perfectly.
    #
    # So create BOTH shapes. A superfluous FIC costs nothing; a missing one is an
    # authentication failure that looks like a scoping bug.
    $ids = $null
    try { $ids = Invoke-Gh api "repos/$GitHubRepo" --jq '[.owner.id,.id]|@tsv' } catch { }
    if ($ids) {
        $ownerId, $repoId = ([string]$ids).Trim() -split "`t"
        $ownerName, $repoName = $GitHubRepo -split '/'
        if ($ownerId -and $repoId) {
            $immutable = "repo:$ownerName@$ownerId/$repoName@$repoId"
            Add-FederatedCred "$ProjectCode-$Environment-env-imm"    "${immutable}:environment:$ghEnv"
        }
        else { Write-Warn2 'could not parse org/repo ids; immutable-subject FICs skipped' }
    }
    else { Write-Warn2 'could not read org/repo ids from GitHub; immutable-subject FICs skipped' }
} else { Write-Warn2 'no GitHub repo resolved; skipping federated credentials' }

$script:State['deployIdentity'] = @{ name = $DeployIdName; clientId = $deployClientId; objectId = $deployObjectId }
if (-not $script:State.envs.ContainsKey($Environment)) { $script:State.envs[$Environment] = @{} }
$script:State.envs[$Environment]['rgName'] = $EnvRg
Save-Checkpoint

# ===========================================================================
# 7. GitHub configuration (+ the OIDC subject-claim template fix)
# ===========================================================================
if ($SkipGitHub -or -not $GitHubRepo) {
    Write-Skip 'GitHub configuration skipped'
} else {
    Write-Step "GitHub configuration for $GitHubRepo"

    # 7a. Leave the OIDC subject claim at its DEFAULT (reset in case a prior run
    #     customized it). workflow_run CD runs in the DEFAULT-branch context, so a
    #     ref-forcing customization (include repo+ref) makes EVERY deploy present
    #     `ref:refs/heads/<default-branch>` and never match the per-env federated
    #     credentials (AADSTS700213). The deploy job declares `environment:<Env>`, so
    #     with the default subject it presents `repo:ORG/REPO:environment:<Env>` —
    #     matched by the environment FICs created above. (See references/oidc-auth.md.)
    if ($PSCmdlet.ShouldProcess($GitHubRepo, 'reset OIDC subject-claim template to default')) {
        $tmpl = @{ use_default = $true } | ConvertTo-Json -Compress
        Invoke-Gh api -X PUT "repos/$GitHubRepo/actions/oidc/customization/sub" `
            --input - -StdIn $tmpl | Out-Null
        Write-Ok 'OIDC subject-claim template = default (environment-scoped FICs)'
    }

    # 7b. Detect User vs Org (some Environment features 422 on personal accounts).
    $owner = $GitHubRepo.Split('/')[0]
    $ownerType = (& gh api "users/$owner" --jq .type 2>$null)

    # 7c. Environments (+ required reviewers on Prod).
    # The environment is the ONLY door to the deploy identity (environment-subject
    # FICs), so it carries the gates:
    #   * deployment branch policy = protected branches only (main is protected in 7e)
    #   * prod: the operator running bootstrap is a required reviewer; failing to set
    #     that is fatal, not a warning — an ungated Prod environment is the hole.
    if ($PSCmdlet.ShouldProcess($ghEnv, 'create/update GitHub environment with gates')) {
        $envBody = @{ deployment_branch_policy = @{ protected_branches = $true; custom_branch_policies = $false } }
        if ($Environment -eq 'prod') {
            $reviewerId = [int64](& gh api user --jq .id)
            $envBody.reviewers = @(@{ type = 'User'; id = $reviewerId })
        }
        try {
            Invoke-Gh api -X PUT "repos/$GitHubRepo/environments/$ghEnv" --input - -StdIn ($envBody | ConvertTo-Json -Depth 5) | Out-Null
            Write-Ok "environment $ghEnv (protected branches only$(if ($Environment -eq 'prod') { ', required reviewer: you' }))"
        }
        catch {
            if ($Environment -eq 'prod') { Fail "could not gate environment ${ghEnv} (branch policy + required reviewer): $_" 4 }
            Write-Warn2 "could not configure environment ${ghEnv}: $_"
        }
    }

    # 7d. Non-secret VARIABLES (the 3 Azure ids are NOT secrets) + TF state.
    function Set-GhVar([string]$name, [string]$value) {
        Invoke-Gh variable set $name --env $ghEnv --repo $GitHubRepo --body $value | Out-Null
        Write-Ok "var $name ($ghEnv)"
    }
    if ($PSCmdlet.ShouldProcess($ghEnv, 'set environment variables')) {
        Set-GhVar 'AZURE_CLIENT_ID'       $deployClientId
        Set-GhVar 'AZURE_TENANT_ID'       $Tenant
        Set-GhVar 'AZURE_SUBSCRIPTION_ID' $SubId
        Set-GhVar 'TF_STATE_RG'           $ProdRg
        Set-GhVar 'TF_STATE_ACCOUNT'      $TfAccount
        Set-GhVar 'TF_STATE_CONTAINER'    'tfstate'
        Set-GhVar 'AZURE_REGION'          $Region
        Set-GhVar 'ACR_NAME'              $AcrName
        Set-GhVar 'ACR_RESOURCE_GROUP'    $ProdRg

        # The deploy identity, published so Terraform can name it as the SQL AAD
        # administrator without a human ever supplying an identity. This is what
        # replaced SQL_ADMIN_LOGIN / SQL_ADMIN_OBJECT_ID: CD runs AS this
        # principal, so it is the database administrator by construction.
        #
        # Passed explicitly rather than read from data.azurerm_client_config so a
        # human running `terraform apply` locally does not briefly make THEMSELVES
        # the SQL admin and cause churn on the next CD run.
        Set-GhVar 'DEPLOY_IDENTITY_NAME'      $DeployIdName
        Set-GhVar 'DEPLOY_IDENTITY_OBJECT_ID' $deployObjectId
    }

    # 7e. Branch protection (required check = ci-status). The branch must exist first —
    # the GitHub API 404s on a non-existent branch.
    if ($PSCmdlet.ShouldProcess($branch, 'enable branch protection')) {
        $branchExists = $null -ne (& gh api "repos/$GitHubRepo/branches/$branch" --jq .name 2>$null)
        if (-not $branchExists) {
            Write-Warn2 "branch '$branch' doesn't exist yet — skipping protection. Create/push '$branch', then re-run to apply the 'ci-status' required check."
        }
        else {
            $bp = @{
                required_status_checks        = @{ strict = $true; contexts = @('ci-status') }
                enforce_admins                = $true
                required_pull_request_reviews = $null
                restrictions                  = $null
            } | ConvertTo-Json -Depth 6
            try { Invoke-Gh api -X PUT "repos/$GitHubRepo/branches/$branch/protection" --input - -StdIn $bp | Out-Null; Write-Ok "branch protection on $branch" }
            catch {
                # Diagnose properly rather than shrugging at "the repo plan".
                # Protection on a PRIVATE repo is gated on the OWNER's plan, and
                # GitHub Pro is a personal-account plan — it does nothing for a
                # repo owned by an organization. Saying "repo plan" sends people
                # to check the wrong subscription, which is exactly what happened.
                $owner = ($GitHubRepo -split '/')[0]
                $ownerType = (& gh api "repos/$GitHubRepo" --jq .owner.type 2>$null)
                $isPrivate = (& gh api "repos/$GitHubRepo" --jq .private 2>$null)
                $planName = if ($ownerType -eq 'Organization') { (& gh api "orgs/$owner" --jq .plan.name 2>$null) } else { $null }

                Write-Warn2 "branch protection on $branch not applied: $_"
                if ($isPrivate -eq 'true' -and $ownerType -eq 'Organization') {
                    Write-Warn2 "  '$owner' is an ORGANIZATION on the '$planName' plan and '$GitHubRepo' is private."
                    Write-Warn2 "  Protection and rulesets on a private repo need the OWNER on Team/Enterprise."
                    Write-Warn2 "  A personal GitHub Pro subscription does NOT cover an org-owned repo."
                    Write-Warn2 "  Options: upgrade the org, make the repo public, or skip protection."
                }
                Write-Warn2 "  Nothing pipeline-critical is lost: CI still runs and workflow_run-gated CD"
                Write-Warn2 "  still refuses a red build. What is lost is the block on a human merging past it."
            }
        }
    }

    Write-Warn2 "Set app SECRETS with: gh secret set <NAME> --env $ghEnv --repo $GitHubRepo (pipe the value via stdin)."
}

# ===========================================================================
# 8. Summary + next steps
# ===========================================================================
Save-Checkpoint
Write-Step 'Done'
Write-Host @"
  Deploy identity (client id)   : $deployClientId
  Tenant / Subscription         : $Tenant / $SubId
  Shared ACR                    : $AcrName  (in $ProdRg)
  TF state                      : $TfAccount / tfstate / $Environment.tfstate

  Next steps:
    1. Set this project's app secrets for the $ghEnv environment (pipe via stdin), e.g.:
         gh secret set <SECRET_NAME> --env $ghEnv --repo $GitHubRepo
         gh variable set <VAR_NAME>  --env $ghEnv --repo $GitHubRepo --body <value>
       (e.g. a Honeybadger key, Cloudflare API token + zone id — whatever the project's
        deploy-reusable.yml syncs into Key Vault / reads as vars.)
    2. Push to '$branch' — CI runs, then CD (workflow_run) deploys to $ghEnv via
       Terraform (root 'terraform/', -var-file=envs/$Environment/terraform.tfvars).
    3. Re-run this script for the next environment (it remembers your answers).
"@
Write-Ok "State cached in $StateFile (gitignored — never commit it)."
exit 0
