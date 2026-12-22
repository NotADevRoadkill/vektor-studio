<#
.SYNOPSIS
    Syncs the Vektor Studio MCP plugin between this Git repository (`plugin/`)
    and the local Antigravity plugin install (`$env:USERPROFILE\.gemini\config\plugins\vektor`).

.EXAMPLE
    # Pull live plugin edits into the Git repo before committing:
    .\scripts\sync-plugin.ps1 -Direction FromInstalled

.EXAMPLE
    # Deploy tracked plugin files from the Git repo to the live Antigravity install:
    .\scripts\sync-plugin.ps1 -Direction ToInstalled
#>
param(
    [ValidateSet("FromInstalled", "ToInstalled")]
    [string]$Direction = "FromInstalled"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$repoPlugin = Join-Path $repoRoot "plugin"
$installedPlugin = Join-Path $env:USERPROFILE ".gemini\config\plugins\vektor"

if ($Direction -eq "FromInstalled") {
    if (-not (Test-Path $installedPlugin)) {
        throw "Installed Vektor plugin not found at: $installedPlugin"
    }
    New-Item -ItemType Directory -Force -Path $repoPlugin | Out-Null
    & robocopy $installedPlugin $repoPlugin /MIR /XD node_modules .git __pycache__ /XF *.log *.tmp | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }
    Write-Host "Synced installed plugin -> $repoPlugin"
} else {
    if (-not (Test-Path $repoPlugin)) {
        throw "Repo plugin directory not found at: $repoPlugin"
    }
    New-Item -ItemType Directory -Force -Path $installedPlugin | Out-Null
    & robocopy $repoPlugin $installedPlugin /MIR /XD node_modules .git __pycache__ /XF *.log *.tmp | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }
    Write-Host "Synced repo plugin -> $installedPlugin"
}
