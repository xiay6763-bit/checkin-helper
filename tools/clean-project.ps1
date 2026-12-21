param([switch]$Preview)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'project-cleanup.psm1') -Force
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$installed = Get-Content -LiteralPath (Join-Path $projectRoot '签到助手\resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Preview) {
  Get-CheckinCleanupPlan -Root $projectRoot -Version $installed.version
} else {
  Invoke-CheckinCleanup -Root $projectRoot -Version $installed.version
}
