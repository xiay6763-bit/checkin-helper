Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:ValidPackageNames = @('checkin-helper', 'anyrouter-checkin-helper')

function Resolve-CheckinCleanupRoot([string]$Root) {
  $resolved = (Resolve-Path -LiteralPath $Root -ErrorAction Stop).ProviderPath
  if ((Get-Item -LiteralPath $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '项目目录不能是链接。' }
  $package = Get-Content -LiteralPath (Join-Path $resolved 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($package.name -notin $script:ValidPackageNames -or -not (Test-Path -LiteralPath (Join-Path $resolved 'app\main.cjs'))) {
    throw '目录不是签到助手项目，未执行清理。'
  }
  return $resolved.TrimEnd('\')
}

function Assert-CheckinCleanupPath([string]$Path, [string]$Root) {
  $absolute = [IO.Path]::GetFullPath($Path)
  if (-not $absolute.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "清理路径超出项目目录：$absolute" }
  # Check every existing ancestor as well as the target; a linked parent also escapes the project.
  $ancestor = $absolute
  while ($ancestor -and $ancestor -ne $Root) {
    if (Test-Path -LiteralPath $ancestor) {
      if ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "保留链接路径：$absolute" }
    }
    $ancestor = [IO.Path]::GetDirectoryName($ancestor)
  }
  return $absolute
}

function Get-CheckinProcessPaths {
  # Keep the strings internal: they are used only to protect active test profiles and executables.
  return @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
    if ($_.ExecutablePath) { [string]$_.ExecutablePath }
    if ($_.CommandLine) { [string]$_.CommandLine }
  })
}

function Test-CheckinPathInUse([string]$Path, [string[]]$ProcessPaths) {
  foreach ($entry in $ProcessPaths) {
    if ($entry.IndexOf($Path, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    if ($entry.IndexOf($Path.Replace('\','/'), [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

function Assert-CheckinInstalledVersion([string]$Root, [string]$Version) {
  $release = Assert-CheckinCleanupPath (Join-Path $Root '签到助手') $Root
  $packagePath = Assert-CheckinCleanupPath (Join-Path $release 'resources\app\package.json') $Root
  $installed = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $provenance = Get-Content -LiteralPath (Assert-CheckinCleanupPath (Join-Path $release 'runtime-source.json') $Root) -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($Version -notmatch '^\d+\.\d+\.\d+$' -or $installed.name -notin $script:ValidPackageNames -or
      $installed.version -ne $Version -or $provenance.applicationVersion -ne $Version -or
      -not (Test-Path -LiteralPath (Join-Path $release '签到助手.exe'))) {
    throw '未确认目标版本安装完成，未执行清理。'
  }
}

function Get-CheckinFileSha256([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Test-CheckinSameApplication([string]$Left, [string]$Right, [string]$Root) {
  $leftApp = Assert-CheckinCleanupPath (Join-Path $Left 'resources\app') $Root
  $rightApp = Assert-CheckinCleanupPath (Join-Path $Right 'resources\app') $Root
  $leftFiles = @(Get-ChildItem -LiteralPath $leftApp -Recurse -File -Force)
  $rightFiles = @(Get-ChildItem -LiteralPath $rightApp -Recurse -File -Force)
  if ($leftFiles.Count -ne $rightFiles.Count) { return $false }
  foreach ($file in $leftFiles) {
    $relative = $file.FullName.Substring($leftApp.Length + 1)
    $other = Assert-CheckinCleanupPath (Join-Path $rightApp $relative) $Root
    [void](Assert-CheckinCleanupPath $file.FullName $Root)
    if (-not (Test-Path -LiteralPath $other -PathType Leaf) -or
        (Get-CheckinFileSha256 $file.FullName) -ne (Get-CheckinFileSha256 $other)) { return $false }
  }
  $leftExe = Assert-CheckinCleanupPath (Join-Path $Left '签到助手.exe') $Root
  $rightExe = Assert-CheckinCleanupPath (Join-Path $Right '签到助手.exe') $Root
  return (Get-CheckinFileSha256 $leftExe) -eq (Get-CheckinFileSha256 $rightExe)
}

function Get-CheckinCleanupPlan {
  param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Version, [string]$KeepBackup = '', [string]$KeepRelease = '', [switch]$ReleasesOnly)
  $rootPath = Resolve-CheckinCleanupRoot $Root
  Assert-CheckinInstalledVersion $rootPath $Version
  $items = @(Get-ChildItem -LiteralPath $rootPath -Force)
  $installedDir = Join-Path $rootPath '签到助手'
  $installedSource = Get-Content -LiteralPath (Join-Path $installedDir 'runtime-source.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($KeepRelease) { $KeepRelease = Assert-CheckinCleanupPath $KeepRelease $rootPath }
  foreach ($item in $items | Where-Object PSIsContainer) {
    if ($item.Name -notmatch '^签到助手-(\d+\.\d+\.\d+)$' -or $item.FullName -eq $KeepRelease) { continue }
    $releaseVersion = $Matches[1]
    # A newer staged version has not been installed yet and must remain available.
    if ([version]$releaseVersion -gt [version]$Version) { continue }
    try {
      $packagePath = Assert-CheckinCleanupPath (Join-Path $item.FullName 'resources\app\package.json') $rootPath
      $package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
      $sourcePath = Assert-CheckinCleanupPath (Join-Path $item.FullName 'runtime-source.json') $rootPath
      $source = Get-Content -LiteralPath $sourcePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($package.name -notin $script:ValidPackageNames -or $package.version -ne $releaseVersion -or
          $source.applicationVersion -ne $releaseVersion -or $source.source -ne 'Electron official GitHub release' -or
          -not (Test-Path -LiteralPath (Join-Path $item.FullName '签到助手.exe') -PathType Leaf) -or
          -not (Test-Path -LiteralPath (Join-Path $item.FullName 'resources\app\app\main.cjs') -PathType Leaf)) { continue }
      # Rebuilding without a version bump may contain changes that are not installed.
      if ($releaseVersion -eq $Version -and
          ($source.archiveSha256 -ne $installedSource.archiveSha256 -or
           -not (Test-CheckinSameApplication $item.FullName $installedDir $rootPath))) { continue }
    } catch { continue }
    [pscustomobject]@{Action='Remove'; Path=$item.FullName; Destination=''; Kind='ObsoleteRelease'}
  }
  # Staging can prune installed releases, but cannot rotate rollback backups or QA files.
  if ($ReleasesOnly) { return }
  $backups = @()
  foreach ($item in $items | Where-Object PSIsContainer) {
    if ($item.Name -notmatch '^签到助手-(\d+\.\d+\.\d+)-备份-(\d{8}-\d{6})$') { continue }
    $backupVersion = $Matches[1]; $stamp = $Matches[2]
    try {
      $packagePath = Assert-CheckinCleanupPath (Join-Path $item.FullName 'resources\app\package.json') $rootPath
      $package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($package.name -in $script:ValidPackageNames -and $package.version -eq $backupVersion -and
          (Test-Path -LiteralPath (Join-Path $item.FullName '签到助手.exe'))) {
        $backups += [pscustomobject]@{Path=$item.FullName; Stamp=$stamp}
      }
    } catch { continue }
  }
  $backups = @($backups | Sort-Object Stamp -Descending)
  if ($KeepBackup) {
    $KeepBackup = Assert-CheckinCleanupPath $KeepBackup $rootPath
    if ($KeepBackup -notin @($backups | ForEach-Object Path)) { throw '指定的新备份无法验证，未清理旧备份。' }
  } elseif ($backups.Count) { $KeepBackup = $backups[0].Path }
  foreach ($backup in $backups) {
    if ($backup.Path -ne $KeepBackup) { [pscustomobject]@{Action='Remove'; Path=$backup.Path; Destination=''; Kind='Backup'} }
  }

  $previewPattern = '^\.qa-(accounts(?:-running(?:-narrow)?)?|balances(?:-narrow)?|merged-(?:add|edit)|password-login|recovery|titlebar-narrow)-(\d+\.\d+\.\d+)\.png$'
  $logPattern = '^\.qa-(build|unit|integration(?:-fixes)?|format|launch)-(\d+\.\d+\.\d+)(\.(?:stdout|stderr))?\.log$'
  $legacyFiles = @('.test-results.log','.test-merged-add.log','.test-merged-add-focused.log','.background-test-results.log','.qa-format-final.log','.qa-notification-fixture.cjs')
  foreach ($item in $items) {
    if ($item.PSIsContainer) {
      if ($item.Name -in @('.qa-api','.qa-background-checkin','.qa-chrome','.qa-edge','.qa-open','.qa-tight-arrows') -or
          $item.Name -match '^\.qa-(?:anyrouter-rate-\d{8}|notification-\d{8}-\d{6}|staged-\d+\.\d+\.\d+-before-layout)$') {
        [pscustomobject]@{Action='Remove'; Path=$item.FullName; Destination=''; Kind='Temporary'}
      }
      continue
    }
    $destination = ''
    if ($item.Name -match $previewPattern -or $item.Name -match $logPattern) {
      # QA previews and logs are disposable once the build is verified.
      $destination = ''
    } elseif ($item.Name -match '^\.source-before-(\d+\.\d+\.\d+)\.zip$') {
      $destination = Join-Path $rootPath ('.artifacts\source-backups\' + $item.Name.TrimStart('.'))
    } elseif ($item.Name -notin $legacyFiles) { continue }
    [pscustomobject]@{Action=$(if ($destination) {'Archive'} else {'Remove'}); Path=$item.FullName; Destination=$destination; Kind='GeneratedFile'}
  }
  $latest = Assert-CheckinCleanupPath (Join-Path $rootPath '.artifacts\latest-check') $rootPath
  if (Test-Path -LiteralPath $latest) {
    [pscustomobject]@{Action='Remove'; Path=$latest; Destination=''; Kind='GeneratedFile'}
  }
  foreach ($extra in @('.artifacts\sakura-core-help.txt', '.artifacts\sakura-core-help-error.txt')) {
    $extraPath = Assert-CheckinCleanupPath (Join-Path $rootPath $extra) $rootPath
    if (Test-Path -LiteralPath $extraPath -PathType Leaf) {
      [pscustomobject]@{Action='Remove'; Path=$extraPath; Destination=''; Kind='Temporary'}
    }
  }
}

function Invoke-CheckinCleanup {
  [CmdletBinding(SupportsShouldProcess)]
  param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Version, [string]$KeepBackup = '', [string]$KeepRelease = '', [switch]$ReleasesOnly, [string[]]$ProcessPaths)
  $rootPath = Resolve-CheckinCleanupRoot $Root
  $plan = @(Get-CheckinCleanupPlan -Root $rootPath -Version $Version -KeepBackup $KeepBackup -KeepRelease $KeepRelease -ReleasesOnly:$ReleasesOnly)
  $canCheckProcesses = $true
  if (-not $PSBoundParameters.ContainsKey('ProcessPaths')) {
    try { $ProcessPaths = @(Get-CheckinProcessPaths) } catch { $canCheckProcesses = $false }
  }
  $removedBytes = [long]0; $removed = 0; $archived = 0; $skipped = @()
  foreach ($entry in $plan) {
    try {
      $target = Assert-CheckinCleanupPath $entry.Path $rootPath
      if (-not (Test-Path -LiteralPath $target)) { continue }
      $item = Get-Item -LiteralPath $target -Force
      if ($item.PSIsContainer -and (-not $canCheckProcesses -or (Test-CheckinPathInUse $target $ProcessPaths))) {
        $skipped += $target; continue
      }
      $tree = @($item)
      if ($item.PSIsContainer) { $tree += @(Get-ChildItem -LiteralPath $target -Recurse -Force -ErrorAction Stop) }
      if (@($tree | Where-Object {$_.Attributes -band [IO.FileAttributes]::ReparsePoint}).Count) { $skipped += $target; continue }
      # Refuse locked files before a recursive operation can partially erase a test profile.
      foreach ($file in $tree | Where-Object {-not $_.PSIsContainer}) {
        $handle = [IO.File]::Open($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        $handle.Dispose()
      }
      if (-not $PSCmdlet.ShouldProcess($target, $entry.Action)) { continue }
      if ($entry.Action -eq 'Archive') {
        $destination = Assert-CheckinCleanupPath $entry.Destination $rootPath
        New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($destination)) -Force | Out-Null
        if (Test-Path -LiteralPath $destination) {
          # A root-level artifact may be older than the fresh result just saved by this build.
          if ((Get-Item -LiteralPath $destination).LastWriteTimeUtc -ge $item.LastWriteTimeUtc) {
            Remove-Item -LiteralPath $target -Force
          } else { Move-Item -LiteralPath $target -Destination $destination -Force }
        } else { Move-Item -LiteralPath $target -Destination $destination }
        $archived++
      } else {
        $size = [long]0
        foreach ($file in $tree) { if (-not $file.PSIsContainer) { $size += $file.Length } }
        Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop
        $removedBytes += [long]$size; $removed++
      }
    } catch { $skipped += $entry.Path; Write-Warning "清理未完成，已保留供下次重试：$($entry.Path)；$($_.Exception.Message)" }
  }
  $artifactsDir = Assert-CheckinCleanupPath (Join-Path $rootPath '.artifacts') $rootPath
  if (-not $ReleasesOnly -and (Test-Path -LiteralPath $artifactsDir -PathType Container)) {
    try {
      $artifactsItem = Get-Item -LiteralPath $artifactsDir -Force
      if (-not ($artifactsItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
          @(Get-ChildItem -LiteralPath $artifactsDir -Force).Count -eq 0 -and
          $PSCmdlet.ShouldProcess($artifactsDir, 'Remove')) {
        Remove-Item -LiteralPath $artifactsDir -Force
      }
    } catch {}
  }
  return [pscustomobject]@{Removed=$removed;Archived=$archived;FreedBytes=$removedBytes;Skipped=$skipped}
}

Export-ModuleMember -Function Get-CheckinFileSha256,Get-CheckinCleanupPlan,Invoke-CheckinCleanup
