param([switch]$AppOnly, [switch]$StageOnly, [string]$PythonExecutable = 'python')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'
$buildTimeUtc = [DateTime]::UtcNow
$taskRoot = [IO.Path]::GetFullPath($PSScriptRoot)
Import-Module (Join-Path $taskRoot 'tools\project-cleanup.psm1') -Force
$outputDir = Join-Path $taskRoot '签到助手'
$runtime = Get-Content -LiteralPath (Join-Path $taskRoot 'electron-runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$package = Get-Content -LiteralPath (Join-Path $taskRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$python = (Get-Command -Name $PythonExecutable -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Assert-ChildPath([string]$Path, [string]$Parent) {
  $absolute = [IO.Path]::GetFullPath($Path)
  $prefix = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
  if (-not $absolute.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "路径超出指定目录：$absolute" }
  return $absolute
}

function Assert-NoLinks([string]$Path) {
  $items = @(Get-Item -LiteralPath $Path -Force) + @(Get-ChildItem -LiteralPath $Path -Recurse -Force)
  if (@($items | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count) { throw "目录包含链接，停止替换：$Path" }
}

function Assert-AppClosed {
  $running = @(Get-Process -Name '签到助手' -ErrorAction SilentlyContinue | Where-Object {
    -not $_.Path -or $_.Path.StartsWith($outputDir + '\', [StringComparison]::OrdinalIgnoreCase)
  })
  if ($running.Count) { throw '请在签到助手点击「退出软件」后重新打包。' }
}

function Update-ShellIconCache([string]$InstallDir) {
  if (-not ('CheckinShellNotify' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CheckinShellNotify {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern void SHChangeNotify(int wEventId, uint uFlags, string dwItem1, IntPtr dwItem2);
  [DllImport("shell32.dll")]
  public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
'@
  }
  $SHCNE_UPDATEITEM = 0x00002000
  $SHCNE_ASSOCCHANGED = 0x08000000
  $SHCNF_IDLIST = 0x0000
  $SHCNF_PATHW = 0x0005
  $SHCNF_FLUSHNOWAIT = 0x2000
  foreach ($rel in @('签到助手.exe', 'resources\app\app\icon.ico', 'resources\app\app\taskbar.ico')) {
    $target = Join-Path $InstallDir $rel
    if (Test-Path -LiteralPath $target) {
      [CheckinShellNotify]::SHChangeNotify($SHCNE_UPDATEITEM, ($SHCNF_PATHW -bor $SHCNF_FLUSHNOWAIT), $target, [IntPtr]::Zero)
    }
  }
  [CheckinShellNotify]::SHChangeNotify($SHCNE_ASSOCCHANGED, ($SHCNF_IDLIST -bor $SHCNF_FLUSHNOWAIT), [IntPtr]::Zero, [IntPtr]::Zero)
}

function Get-OfficialArchive {
  $cacheDir = Join-Path ([IO.Path]::GetTempPath()) ('checkin-electron-cache\' + $runtime.version)
  New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
  $archivePath = Assert-ChildPath (Join-Path $cacheDir $runtime.archive) $cacheDir
  if (-not (Test-Path -LiteralPath $archivePath)) {
    $partial = Assert-ChildPath ($archivePath + '.' + [guid]::NewGuid().ToString('N') + '.download') $cacheDir
    try {
      Write-Output "正在下载官方 Electron $($runtime.version)…" | Out-Host
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -UseBasicParsing -Uri $runtime.url -OutFile $partial -TimeoutSec 300
      if ((Get-CheckinFileSha256 $partial) -ne $runtime.sha256) { throw '官方 Electron 下载校验失败，未使用该文件。' }
      Move-Item -LiteralPath $partial -Destination $archivePath
    } finally {
      if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath (Assert-ChildPath $partial $cacheDir) -Force }
    }
  }
  if ((Get-CheckinFileSha256 $archivePath) -ne $runtime.sha256) { throw "Electron 缓存校验失败，请移除损坏的文件后重试：$archivePath" }
  return $archivePath
}

if ($runtime.version -notmatch '^\d+\.\d+\.\d+$' -or $runtime.platform -ne 'win32' -or $runtime.architecture -ne 'x64' -or $runtime.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Electron 版本锁定文件无效。' }
$expectedArchive = "electron-v$($runtime.version)-win32-x64.zip"
$expectedUrl = "https://github.com/electron/electron/releases/download/v$($runtime.version)/$expectedArchive"
if ($runtime.archive -ne $expectedArchive -or $runtime.url -ne $expectedUrl) { throw '运行时必须来自 Electron 官方 GitHub 发布地址。' }
if ($package.productName -ne '签到助手' -or $package.version -notmatch '^\d+\.\d+\.\d+$') { throw '应用名称或版本无效。' }
if (-not $StageOnly) { Assert-AppClosed }

$workDir = Assert-ChildPath (Join-Path $taskRoot ('.build-' + [guid]::NewGuid().ToString('N'))) $taskRoot
$candidate = Assert-ChildPath (Join-Path $workDir '签到助手') $workDir
$previous = Assert-ChildPath (Join-Path $workDir 'previous') $workDir
$keepWorkDir = $false
$backupDir = ''
New-Item -ItemType Directory -Path $candidate -Force | Out-Null
try {
  $candidateExe = Join-Path $candidate '签到助手.exe'
  if ($AppOnly) {
    $sourceFile = Join-Path $outputDir 'runtime-source.json'
    if (-not (Test-Path -LiteralPath $sourceFile)) { throw '现有程序尚未使用可验证的官方运行时，请先不带 -AppOnly 完整打包一次。' }
    $source = Get-Content -LiteralPath $sourceFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($source.archiveSha256 -ne $runtime.sha256 -or $source.url -ne $runtime.url -or $source.electronVersion -ne $runtime.version) { throw '现有运行时与锁定版本不一致，请完整打包。' }
    Assert-NoLinks $outputDir
    foreach ($file in $source.runtimeFiles) {
      $origin = Assert-ChildPath (Join-Path $outputDir $file.path) $outputDir
      if ((Get-CheckinFileSha256 $origin) -ne $file.sha256) { throw "现有运行文件校验失败，请完整打包：$($file.path)" }
      $destination = Assert-ChildPath (Join-Path $candidate $file.path) $candidate
      New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($destination)) -Force | Out-Null
      Copy-Item -LiteralPath $origin -Destination $destination
    }
    $originalExeSha = $source.originalExecutableSha256
  } else {
    $archivePath = Get-OfficialArchive
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
      foreach ($entry in $archive.Entries) {
        [void](Assert-ChildPath (Join-Path $candidate $entry.FullName) $candidate)
      }
    } finally { $archive.Dispose() }
    Expand-Archive -LiteralPath $archivePath -DestinationPath $candidate -Force
    $originalExe = Join-Path $candidate 'electron.exe'
    $originalExeSha = Get-CheckinFileSha256 $originalExe
    Move-Item -LiteralPath (Assert-ChildPath $originalExe $candidate) -Destination (Assert-ChildPath $candidateExe $candidate)
    Move-Item -LiteralPath (Assert-ChildPath (Join-Path $candidate 'LICENSE') $candidate) -Destination (Join-Path $candidate 'LICENSE.electron.txt')
    $defaultApp = Assert-ChildPath (Join-Path $candidate 'resources\default_app.asar') $candidate
    if (Test-Path -LiteralPath $defaultApp) { Remove-Item -LiteralPath $defaultApp -Force }
  }
  if ((Get-Content -LiteralPath (Join-Path $candidate 'version') -Raw).Trim() -ne $runtime.version) { throw '提取的运行时版本不正确。' }
  $appDir = Join-Path $candidate 'resources\app'
  New-Item -ItemType Directory -Path $appDir -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $taskRoot 'app') -Destination $appDir -Recurse
  Copy-Item -LiteralPath (Join-Path $taskRoot 'package.json') -Destination $appDir
  & $python (Join-Path $taskRoot 'tools\set-app-icon.py') $candidateExe (Join-Path $taskRoot 'app\icon.ico')
  if ($LASTEXITCODE -ne 0) { throw '设置程序图标失败。' }
  & $python (Join-Path $taskRoot 'tools\set-app-name.py') $candidateExe $package.productName --version $package.version
  if ($LASTEXITCODE -ne 0) { throw '设置程序名称和版本失败。' }

  $localeDir = Assert-ChildPath (Join-Path $candidate 'locales') $candidate
  Get-ChildItem -LiteralPath $localeDir -File | Where-Object { $_.Name -notin @('en-US.pak','zh-CN.pak') } | ForEach-Object {
    Remove-Item -LiteralPath (Assert-ChildPath $_.FullName $localeDir) -Force
  }
  $runtimeFiles = @(Get-ChildItem -LiteralPath $candidate -Recurse -File | Where-Object {
    -not $_.FullName.StartsWith($appDir + '\', [StringComparison]::OrdinalIgnoreCase)
  } | Sort-Object FullName | ForEach-Object {
    # ZIP's 1980 placeholder can become 1979 UTC in positive time zones;
    # Windows Explorer then omits its modified date. Use the package build time.
    if ($_.LastWriteTimeUtc -lt [DateTime]::new(1980,1,2,0,0,0,[DateTimeKind]::Utc)) {
      [IO.File]::SetLastWriteTimeUtc($_.FullName,$buildTimeUtc)
    }
    [ordered]@{path=$_.FullName.Substring($candidate.Length + 1).Replace('\','/');sha256=(Get-CheckinFileSha256 $_.FullName)}
  })
  $provenance = [ordered]@{
    source='Electron official GitHub release';electronVersion=$runtime.version;platform=$runtime.platform;architecture=$runtime.architecture
    url=$runtime.url;checksumsUrl=$runtime.checksumsUrl;archiveSha256=$runtime.sha256;originalExecutableSha256=$originalExeSha
    applicationVersion=$package.version;builtAtUtc=$buildTimeUtc.ToString('o');runtimeFiles=$runtimeFiles
  }
  [IO.File]::WriteAllText((Join-Path $candidate 'runtime-source.json'),($provenance | ConvertTo-Json -Depth 6),[Text.UTF8Encoding]::new($false))

  Copy-Item -LiteralPath (Join-Path $taskRoot 'tests\app-smoke.cjs') -Destination (Join-Path $appDir 'app\smoke-runner.cjs')
  $qaDir = Join-Path $workDir 'smoke'
  New-Item -ItemType Directory -Path $qaDir -Force | Out-Null
  # An Electron-based terminal can pass its own Node-only mode to the app.
  $previousRunAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    $env:ELECTRON_RUN_AS_NODE = $null
    $smoke = Start-Process -FilePath $candidateExe -ArgumentList '--smoke-test','--offline' -WorkingDirectory $qaDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $qaDir 'stdout.log') -RedirectStandardError (Join-Path $qaDir 'stderr.log')
  } finally {
    $env:ELECTRON_RUN_AS_NODE = $previousRunAsNode
  }
  if (-not $smoke.WaitForExit(30000)) { $smoke.Kill(); $smoke.WaitForExit(); throw '新程序离线启动检查超时，未替换现有版本。' }
  $reportFile = Join-Path $qaDir 'offline-smoke-result.json'
  if (-not (Test-Path -LiteralPath $reportFile)) { throw "新程序未生成离线检查报告，未替换现有版本。诊断：$(Get-Content -LiteralPath (Join-Path $qaDir 'stderr.log') -Raw)" }
  $report = Get-Content -LiteralPath $reportFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($report.title -ne $package.productName -or $report.version -ne $package.version -or $report.runtime.electron -ne $runtime.version) { throw '新程序名称、版本或运行时检查失败。' }
  foreach ($field in @('bridgeReady','addButton','checkAllDisabled','completedCheckinButtonsDisabled','completedBadgesRemoved','noDuplicatePageTitles','compactSiteNames','startupToggle','settingsVisible','addFailurePreservesDialog','addRemarkPreserved','compactDialog','sitePreserved','allSiteOptions','customUrlHidden','reloginSelected','addRetryEnabled','addFailureNoAccount','simpleSiteNames','customUrlInline','customUrlNoExtraRow','customUrlFocused','customUrlArrowAccessible','loginChoiceRemoved','loginPendingKeepsDialog','loginPendingNotSaved','loginPendingSubmitDisabled','loginPendingCancelEnabled')) {
    if ($report.$field -ne $true) { throw "新程序离线检查失败：$field" }
  }
  foreach ($field in @('overflow','settingsOverflow','addDialogOverflow')) {
    if ($report.$field -ne $false) { throw "新程序布局检查失败：$field" }
  }
  foreach ($field in @('notificationToggle','nextRunHiddenWhenDisabled','stopControlAvailable','independentControls','inProgressFeedback','confirmedAccountsUpdateDuringRun','manualRecoveryControls','recoveryWarningHidden','logRowMatchesAccountHeight','logSiteFilterWorks','settingsRowMatchesAccountHeight','settingsRowsContiguous')) {
    if ($report.$field -ne $true) { throw "新程序功能检查失败：$field" }
  }
  if ($report.accountsOverflow -ne $false) { throw '签到中的账号列表出现横向溢出。' }
  if ($report.runningNarrowOverflow -ne $false) { throw '窄窗口任务控件出现横向溢出。' }
  if ($report.recoveryOverflow -ne $false) { throw '访问限制提示出现横向溢出。' }
  if ($report.rewardConfirmationUi -ne $true -or $report.rewardConfirmationOverflow -ne $false) { throw '签到结果待确认与复查界面检查失败。' }
  if ($report.rewardConfirmationSingleLine -ne $true) { throw '签到结果提示在窄窗口中未保持单行。' }
  if ($report.balanceUiVerified -ne $true) { throw '账号余额与总余额显示检查失败。' }
  if ($report.browserFailureLogsSeparate -ne $true -or $report.redundantSuccessLogHidden -ne $true -or $report.browserFailurePreservesCompletion -ne $true -or $report.browserFailureLogsOverflow -ne $false) {
    throw '浏览器打开失败与签到结果的区分检查未通过。'
  }
  foreach ($field in @('orderArrowControls','orderMovesBothWays','orderDisabledWhileBusy','orderNarrowLayout')) {
    if ($report.$field -ne $true) { throw "账号排序检查失败：$field" }
  }
  foreach ($layout in @($report.titlebar,$report.titlebarNarrow)) {
    if (-not $layout.overlayVisible -or -not $layout.quitBeforeControls -or -not $layout.dragRegionsCorrect -or -not $layout.singleExitButton -or -not $layout.contentBelowTitlebar) {
      throw ('标题栏退出按钮布局检查失败：' + ($layout | ConvertTo-Json -Compress))
    }
  }
  foreach ($field in @('mergedAddVisible','addCredentialsRemoved','loginHintRemoved','websiteAddButton','separateLoginRemoved','mergedEditVisible','editRemarkOnly','removePasswordOptionAbsent')) {
    if ($report.$field -ne $true) { throw "添加/编辑账号界面检查失败：$field" }
  }
  if ($report.mergedAddOverflow -ne $false -or $report.mergedEditOverflow -ne $false) { throw '添加或编辑账号界面出现溢出。' }
  Remove-Item -LiteralPath (Join-Path $appDir 'app\smoke-runner.cjs') -Force
  Write-Output "官方 Electron $($report.runtime.electron) / 应用 $($report.version)：离线启动和界面检查通过。"

  if ($StageOnly) {
    $releaseDir = Assert-ChildPath (Join-Path $taskRoot ("签到助手-" + $package.version)) $taskRoot
    if (Test-Path -LiteralPath $releaseDir) { throw "待更新版本已存在，未覆盖：$releaseDir" }
    Move-Item -LiteralPath (Assert-ChildPath $candidate $workDir) -Destination $releaseDir
    try {
      $installedPackagePath = Join-Path $outputDir 'resources\app\package.json'
      if (Test-Path -LiteralPath $installedPackagePath) {
        $installedPackage = Get-Content -LiteralPath $installedPackagePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $cleanup = Invoke-CheckinCleanup -Root $taskRoot -Version $installedPackage.version -KeepRelease $releaseDir -ReleasesOnly
        Write-Output ("待更新版本已生成：清理 {0} 个已淘汰的版本目录，释放 {1:N1} MB；保留新生成的版本和现有回退备份。" -f $cleanup.Removed,($cleanup.FreedBytes/1MB))
        if ($cleanup.Skipped.Count) { Write-Warning '部分版本目录正在使用或无法安全清理，已保留，下次打包时重试。' }
      }
    } catch { Write-Warning "待更新版本已生成，旧版本目录清理暂未完成：$($_.Exception.Message)" }
    Write-Output (Join-Path $releaseDir '签到助手.exe')
    return
  }
  Assert-AppClosed
  if (Test-Path -LiteralPath $outputDir) {
    Assert-NoLinks $outputDir
    $keepWorkDir = $true
    Move-Item -LiteralPath (Assert-ChildPath $outputDir $taskRoot) -Destination $previous
  }
  try {
    Move-Item -LiteralPath (Assert-ChildPath $candidate $workDir) -Destination (Assert-ChildPath $outputDir $taskRoot)
  } catch {
    if ((Test-Path -LiteralPath $previous) -and -not (Test-Path -LiteralPath $outputDir)) {
      Move-Item -LiteralPath (Assert-ChildPath $previous $workDir) -Destination (Assert-ChildPath $outputDir $taskRoot)
      $keepWorkDir = $false
    }
    throw
  }
  if (Test-Path -LiteralPath $previous) {
    $previousPackage = Get-Content -LiteralPath (Join-Path $previous 'resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($previousPackage.version -notmatch '^\d+\.\d+\.\d+$') { throw '旧版版本号无效，恢复目录已保留。' }
    $backupDir = Assert-ChildPath (Join-Path $taskRoot ('签到助手-' + $previousPackage.version + '-备份-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))) $taskRoot
    Assert-NoLinks $previous
    Move-Item -LiteralPath (Assert-ChildPath $previous $workDir) -Destination $backupDir
  }
  $keepWorkDir = $false
  try {
    Update-ShellIconCache $outputDir
  } catch { Write-Warning "程序已更新，通知系统刷新图标缓存失败：$($_.Exception.Message)" }
  try {
    $cleanup = Invoke-CheckinCleanup -Root $taskRoot -Version $package.version -KeepBackup $backupDir
    Write-Output ("更新后清理：删除 {0} 项，归档 {1} 项，释放 {2:N1} MB；已处理旧备份及已淘汰的版本目录，保留最近一份回退备份。" -f $cleanup.Removed,$cleanup.Archived,($cleanup.FreedBytes/1MB))
    if ($cleanup.Skipped.Count) { Write-Warning '部分文件正在使用或无法安全清理，已保留，下次更新时重试。' }
  } catch { Write-Warning "程序已更新，自动清理暂未完成：$($_.Exception.Message)" }
  Write-Output (Join-Path $outputDir '签到助手.exe')
} finally {
  if ($keepWorkDir) {
    Write-Warning "请保留恢复目录：$workDir"
  } elseif (Test-Path -LiteralPath $workDir) {
    Assert-NoLinks $workDir
    Remove-Item -LiteralPath (Assert-ChildPath $workDir $taskRoot) -Recurse -Force
  }
}
