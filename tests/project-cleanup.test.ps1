$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot '..\tools\project-cleanup.psm1') -Force
$parent = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$testRoot = Join-Path $parent ('.cleanup-tests-' + [guid]::NewGuid().ToString('N'))
$project = Join-Path $testRoot 'project'
$checks = 0
function Check([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw $Message }
  $script:checks++
}
function Write-Fixture([string]$Relative, [string]$Text = 'fixture') {
  $target = Join-Path $project $Relative
  New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($target)) -Force | Out-Null
  [IO.File]::WriteAllText($target,$Text,[Text.UTF8Encoding]::new($false))
}
function New-Backup([string]$Name,[string]$Version,[string]$PkgName = 'checkin-helper') {
  Write-Fixture ($Name + '\resources\app\package.json') ('{"name":"' + $PkgName + '","version":"' + $Version + '"}')
  Write-Fixture ($Name + '\签到助手.exe')
}
function New-Release([string]$Name,[string]$Version) {
  New-Backup $Name $Version
  Write-Fixture ($Name + '\resources\app\app\main.cjs')
  Write-Fixture ($Name + '\runtime-source.json') ('{"source":"Electron official GitHub release","applicationVersion":"' + $Version + '","archiveSha256":"fixture-sha"}')
}
$old = '签到助手-1.8.1-备份-20261113-123123'
$new = '签到助手-1.8.7-备份-20261113-145801'
$oldRelease = '签到助手-1.8.2'
$sameRelease = '签到助手-1.8.8'
$futureRelease = '签到助手-1.8.10'
$link = Join-Path $project '.qa-open\linked'
$handle = $null
function Remove-TestLink {
  $absolute = [IO.Path]::GetFullPath($link)
  if (-not $absolute.StartsWith($project + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid fixture link path.' }
  if (Test-Path -LiteralPath $absolute) {
    if (-not ((Get-Item -LiteralPath $absolute -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Expected a fixture junction.' }
    # Windows PowerShell 5.1 Remove-Item can fail on junctions; delete only the link itself.
    [IO.Directory]::Delete($absolute)
  }
}
try {
  Write-Fixture 'package.json' '{"name":"checkin-helper","version":"1.8.8"}'
  Write-Fixture 'app\main.cjs'
  Write-Fixture 'tests\keep.test.cjs'
  Write-Fixture 'tools\keep.ps1'
  Write-Fixture 'node_modules\keep.txt'
  New-Release '签到助手' '1.8.8'
  New-Release $oldRelease '1.8.2'
  New-Release $sameRelease '1.8.8'
  New-Release $futureRelease '1.8.10'
  New-Backup '签到助手-1.8.3' '1.8.3'
  New-Backup $old '1.8.1' 'anyrouter-checkin-helper'; New-Backup $new '1.8.7'
  New-Backup '签到助手-9.0.0-备份-20261114-100000' 'different-version'
  Write-Fixture '.qa-api\profile\cache.bin'
  New-Item -ItemType Directory -Path (Join-Path $project '.qa-chrome') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $project '.qa-edge') -Force | Out-Null
  Write-Fixture '.qa-accounts-1.8.7.png'
  Write-Fixture '.qa-accounts-1.8.8.png'
  Write-Fixture '.qa-unit-1.8.8.log'
  Write-Fixture '.qa-my-notes.txt'
  Write-Fixture '.build-recovery\previous\keep.txt'
  Write-Fixture '.source-before-1.8.8.zip'
  $plan = @(Get-CheckinCleanupPlan -Root $project -Version '1.8.8')
  $planSummary = ($plan | ForEach-Object { "$($_.Kind):$(Split-Path -Leaf $_.Path)" }) -join ', '
  Check ($plan.Count -eq 10) "Verified old releases and identical installed releases are included with recognized generated files and backups. Actual ($($plan.Count)): $planSummary"
  Check (Test-Path -LiteralPath (Join-Path $project $old)) 'Preview must not delete anything.'
  $stagePlan = @(Get-CheckinCleanupPlan -Root $project -Version '1.8.8' -KeepRelease (Join-Path $project $sameRelease) -ReleasesOnly)
  Check ($stagePlan.Count -eq 1 -and $stagePlan[0].Path -eq (Join-Path $project $oldRelease)) 'Staging plans only obsolete releases and protects the just-built same-version release.'
  $stageResult = Invoke-CheckinCleanup -Root $project -Version '1.8.8' -KeepRelease (Join-Path $project $sameRelease) -ReleasesOnly -ProcessPaths @((Join-Path $project ($oldRelease + '\签到助手.exe')))
  Check ($stageResult.Removed -eq 0 -and $stageResult.Skipped.Count -eq 1) 'Staging also protects running versioned releases.'
  Check ((Test-Path -LiteralPath (Join-Path $project $old)) -and (Test-Path -LiteralPath (Join-Path $project '.qa-api'))) 'Staging never removes existing rollback backups or QA files.'
  $rejected = $false
  try { Invoke-CheckinCleanup -Root $project -Version '1.8.9' -ProcessPaths @() | Out-Null } catch { $rejected = $true }
  Check $rejected 'An uninstalled update must not remove recovery files.'
  Check (Test-Path -LiteralPath (Join-Path $project $old)) 'Failed update preserves the previous backup.'
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() -WhatIf | Out-Null
  Check (Test-Path -LiteralPath (Join-Path $project '.qa-api')) 'WhatIf does not delete test profiles.'
  $busy = @('--user-data-dir=' + (Join-Path $project '.qa-api\profile'), (Join-Path $project ($old + '\签到助手.exe')), (Join-Path $project ($oldRelease + '\签到助手.exe')))
  $result = Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths $busy
  Check ($result.Skipped.Count -eq 3) 'Active test profiles, running backups and running versioned releases stay intact.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project $sameRelease))) 'The redundant same-version staged application is removed after installation.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.qa-chrome'))) 'Empty test directories are removed successfully.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.qa-edge'))) 'Edge integration temporary directories are removed successfully.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.qa-accounts-1.8.8.png'))) 'QA screenshots are removed instead of kept.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.qa-unit-1.8.8.log'))) 'QA logs are removed instead of kept.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.artifacts\latest-check'))) 'Latest-check artifacts directory is not kept.'
  Check (Test-Path -LiteralPath (Join-Path $project '.artifacts\source-backups\source-before-1.8.8.zip')) 'Source backup is preserved.'
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (-not (Test-Path -LiteralPath (Join-Path $project $old))) 'The older program backup is removed after success.'
  Check (-not (Test-Path -LiteralPath (Join-Path $project $oldRelease))) 'The older versioned release is removed when no longer running.'
  Check (Test-Path -LiteralPath (Join-Path $project $new)) 'The newest verified program backup is retained.'
  foreach ($name in @('app\main.cjs','tests\keep.test.cjs','tools\keep.ps1','node_modules\keep.txt','.qa-my-notes.txt','.build-recovery\previous\keep.txt','签到助手-9.0.0-备份-20261114-100000','签到助手-1.8.3',$futureRelease)) {
    Check (Test-Path -LiteralPath (Join-Path $project $name)) ('Must preserve: ' + $name)
  }
  New-Release $sameRelease '1.8.8'
  Write-Fixture ($sameRelease + '\resources\app\app\main.cjs') 'not-installed-yet'
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (Test-Path -LiteralPath (Join-Path $project $sameRelease)) 'Different application contents with the same version must be preserved.'
  Write-Fixture ($sameRelease + '\resources\app\app\main.cjs')
  Write-Fixture ($sameRelease + '\签到助手.exe') 'different-executable'
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (Test-Path -LiteralPath (Join-Path $project $sameRelease)) 'A different same-version executable must be preserved.'
  Write-Fixture ($sameRelease + '\签到助手.exe')
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (-not (Test-Path -LiteralPath (Join-Path $project $sameRelease))) 'Only an identical same-version build is removed.'
  Write-Fixture '.qa-api\locked.bin'
  $handle = [IO.File]::Open((Join-Path $project '.qa-api\locked.bin'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() -WarningAction SilentlyContinue | Out-Null
  Check (Test-Path -LiteralPath (Join-Path $project '.qa-api\locked.bin')) 'Locked files are preserved.'
  $handle.Dispose(); $handle = $null
  $foreign = Join-Path $testRoot 'outside-project'
  New-Item -ItemType Directory -Path $foreign -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $foreign 'keep.txt'),'outside')
  New-Item -ItemType Directory -Path (Split-Path -Parent $link) -Force | Out-Null
  New-Item -ItemType Junction -Path $link -Target $foreign | Out-Null
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (Test-Path -LiteralPath (Join-Path $foreign 'keep.txt')) 'A junction never permits deleting files outside the project.'
  Check (Test-Path -LiteralPath $link) 'The linked test directory is retained.'
  Remove-TestLink
  Write-Fixture '.artifacts\latest-check\accounts.png'
  Write-Fixture '.artifacts\latest-check\report.json'
  Invoke-CheckinCleanup -Root $project -Version '1.8.8' -ProcessPaths @() | Out-Null
  Check (-not (Test-Path -LiteralPath (Join-Path $project '.artifacts\latest-check'))) 'Cleanup removes .artifacts/latest-check screenshots and reports automatically.'
  Write-Output "Cleanup checks passed: $checks"
} finally {
  if ($handle) { $handle.Dispose() }
  Remove-TestLink
  $resolved = [IO.Path]::GetFullPath($testRoot)
  if ([IO.Path]::GetDirectoryName($resolved) -ne $parent -or [IO.Path]::GetFileName($resolved) -notmatch '^\.cleanup-tests-[a-f0-9]{32}$') { throw 'Invalid test cleanup path.' }
  if (Test-Path -LiteralPath $resolved) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
