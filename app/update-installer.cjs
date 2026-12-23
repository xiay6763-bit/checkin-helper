'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parseVersion, RELEASE_REPO } = require('./update-checker.cjs');

const MAX_INSTALLER_BYTES = 250 * 1024 * 1024;
const CHECKSUM_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const UPDATE_SUBDIR = 'CheckinHelper-update';

function normalizeReleaseVersion(version) {
  const parts = parseVersion(version);
  if (!parts) throw new Error('无效的目标版本号。');
  return parts.join('.');
}

function installerFileName(version) {
  return `CheckinHelper-Setup-${normalizeReleaseVersion(version)}.exe`;
}

function releaseDownloadUrl(version, filename) {
  const normalized = normalizeReleaseVersion(version);
  const expectedSetup = `CheckinHelper-Setup-${normalized}.exe`;
  if (filename !== expectedSetup && filename !== 'SHA256SUMS.txt') {
    throw new Error('不允许下载未知的更新文件。');
  }
  return `https://github.com/${RELEASE_REPO}/releases/download/v${normalized}/${filename}`;
}

function parseSha256Sums(content, targetFile) {
  const expectedName = String(targetFile || '').trim().toLowerCase();
  if (!expectedName || typeof content !== 'string') return '';
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const fileToken = match[2].trim().replace(/^["']|["']$/g, '');
    const baseName = path.win32.basename(fileToken).toLowerCase();
    if (baseName === expectedName) return match[1].toLowerCase();
  }
  return '';
}

function isInstalledApp(execPath, fileSystem = fs) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const dir = path.dirname(execPath);
  try {
    const entries = fileSystem.readdirSync(dir);
    return entries.some((name) => /^unins\d{3}\.exe$/i.test(String(name)));
  } catch {
    return false;
  }
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function buildUpdateScript({ pid, installerPath, exePath, installDir, silent }) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : 0;
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$targetPid = ${safePid}`,
    `$installer = ${psSingleQuote(installerPath)}`,
    `$exePath = ${psSingleQuote(exePath)}`,
    `$installDir = ${psSingleQuote(installDir)}`,
    `$silent = $${silent ? 'true' : 'false'}`,
    'if ($targetPid -gt 0) {',
    '  for ($i = 0; $i -lt 150; $i++) {',
    '    if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }',
    '    Start-Sleep -Milliseconds 200',
    '  }',
    '}',
    'if (Test-Path -LiteralPath $installer) {',
    '  if ($silent) {',
    '    $args = @(',
    "      '/VERYSILENT',",
    "      '/SUPPRESSMSGBOXES',",
    "      '/NORESTART',",
    "      '/SP-',",
    "      '/CLOSEAPPLICATIONS',",
    '      "/DIR=$installDir"',
    '    )',
    '    $proc = Start-Process -FilePath $installer -ArgumentList $args -Wait -PassThru',
    '    if ($proc -and $proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $exePath)) {',
    '      Start-Process -FilePath $exePath',
    '    }',
    '    Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue',
    '  } else {',
    '    $proc = Start-Process -FilePath $installer -Wait -PassThru',
    '    Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
    'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '',
  ];
  return '\uFEFF' + lines.join('\r\n');
}

function linkAbortSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error('timeout'));
        }, timeoutMs)
      : null;
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    },
  };
}

async function downloadAndVerifyUpdate({
  version,
  currentVersion = '',
  fetchImpl,
  tempDir,
  onProgress = () => {},
  signal,
  fileSystem = fs,
  cryptoImpl = crypto,
  maxBytes = MAX_INSTALLER_BYTES,
  checksumTimeoutMs = CHECKSUM_TIMEOUT_MS,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持自动下载更新。');
  if (!tempDir) throw new Error('无法确定临时下载目录。');

  const normalized = normalizeReleaseVersion(version);
  const setupName = installerFileName(normalized);
  const checksumUrl = releaseDownloadUrl(normalized, 'SHA256SUMS.txt');
  const setupUrl = releaseDownloadUrl(normalized, setupName);
  const userAgent = `checkin-helper/${currentVersion || '0.0.0'}`;

  onProgress({ stage: 'downloading', progress: 0 });

  // 1. Fetch and parse SHA256SUMS.txt first so we never keep an unverified binary.
  let expectedSha256 = '';
  const sumGuard = linkAbortSignal(signal, checksumTimeoutMs);
  try {
    const sumRes = await fetchImpl(checksumUrl, {
      method: 'GET',
      headers: { 'User-Agent': userAgent },
      signal: sumGuard.signal,
    });
    if (sumRes.status === 404) {
      throw new Error('该版本安装包正在构建或未上传校验文件，请稍后重试。');
    }
    if (!sumRes.ok) {
      throw new Error(`获取更新校验信息失败（HTTP ${sumRes.status}），请稍后重试。`);
    }
    const sumText = await sumRes.text();
    expectedSha256 = parseSha256Sums(sumText, setupName);
    if (!expectedSha256) {
      throw new Error('更新校验文件中缺少安装包哈希，已取消更新。');
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (sumGuard.didTimeout()) throw new Error('连接 GitHub 获取校验信息超时，请检查网络后重试。');
    throw error;
  } finally {
    sumGuard.cleanup();
  }

  // 2. Download installer stream to temp .part file while hashing.
  const updateDir = path.join(tempDir, UPDATE_SUBDIR);
  fileSystem.mkdirSync(updateDir, { recursive: true });
  const finalPath = path.join(updateDir, setupName);
  const partPath = `${finalPath}.${Date.now()}.part`;
  const dlGuard = linkAbortSignal(signal, downloadTimeoutMs);
  let fd = null;
  try {
    const dlRes = await fetchImpl(setupUrl, {
      method: 'GET',
      headers: { 'User-Agent': userAgent },
      signal: dlGuard.signal,
    });
    if (dlRes.status === 404) {
      throw new Error('该版本安装包尚未上传完成，请稍后重试。');
    }
    if (!dlRes.ok) {
      throw new Error(`下载更新失败（HTTP ${dlRes.status}），请稍后重试。`);
    }

    const rawLength = dlRes.headers?.get?.('content-length');
    const totalBytes = rawLength && /^\d+$/.test(String(rawLength).trim()) ? Number(rawLength) : 0;
    if (totalBytes > maxBytes) {
      throw new Error('更新安装包大小异常，已取消下载。');
    }

    const hash = cryptoImpl.createHash('sha256');
    fd = fileSystem.openSync(partPath, 'w');
    let downloadedBytes = 0;
    let lastReportedPct = 0;

    const consumeChunk = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!buf.length) return;
      downloadedBytes += buf.length;
      if (downloadedBytes > maxBytes) {
        throw new Error('更新安装包大小异常，已取消下载。');
      }
      hash.update(buf);
      fileSystem.writeSync(fd, buf, 0, buf.length);
      if (totalBytes > 0) {
        const pct = Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100));
        if (pct > lastReportedPct) {
          lastReportedPct = pct;
          onProgress({ stage: 'downloading', progress: pct, downloadedBytes, totalBytes });
        }
      }
    };

    if (dlRes.body && typeof dlRes.body.getReader === 'function') {
      const reader = dlRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          consumeChunk(value);
        }
      } finally {
        reader.releaseLock?.();
      }
    } else if (typeof dlRes.arrayBuffer === 'function') {
      const arrayBuf = await dlRes.arrayBuffer();
      consumeChunk(new Uint8Array(arrayBuf));
    } else {
      throw new Error('无法读取更新下载数据流。');
    }

    fileSystem.closeSync(fd);
    fd = null;

    if (downloadedBytes === 0) {
      throw new Error('下载的更新文件为空，请稍后重试。');
    }

    // 3. Verify SHA256 integrity.
    onProgress({ stage: 'verifying', progress: 100, downloadedBytes, totalBytes: totalBytes || downloadedBytes });
    const actualSha256 = hash.digest('hex').toLowerCase();
    if (actualSha256 !== expectedSha256) {
      throw new Error('安装包完整性校验失败，已取消更新，请重试。');
    }

    try {
      fileSystem.rmSync(finalPath, { force: true });
    } catch {}
    fileSystem.renameSync(partPath, finalPath);
    return {
      version: normalized,
      installerPath: finalPath,
      sha256: actualSha256,
    };
  } catch (error) {
    if (fd !== null) {
      try {
        fileSystem.closeSync(fd);
      } catch {}
      fd = null;
    }
    try {
      fileSystem.rmSync(partPath, { force: true });
    } catch {}
    if (signal?.aborted) throw error;
    if (dlGuard.didTimeout()) throw new Error('下载更新超时，请检查网络或代理后重试。');
    throw error;
  } finally {
    dlGuard.cleanup();
  }
}

function launchUpdateInstaller({
  installerPath,
  execPath,
  pid = process.pid,
  tempDir,
  silent,
  spawnImpl = spawn,
  fileSystem = fs,
}) {
  if (!installerPath || !execPath || !tempDir) {
    throw new Error('启动更新程序参数不完整。');
  }
  const updateDir = path.join(tempDir, UPDATE_SUBDIR);
  fileSystem.mkdirSync(updateDir, { recursive: true });
  const scriptPath = path.join(updateDir, `apply-update-${pid}-${Date.now()}.ps1`);
  const useSilent = silent === undefined ? isInstalledApp(execPath, fileSystem) : Boolean(silent);
  const scriptContent = buildUpdateScript({
    pid,
    installerPath,
    exePath: execPath,
    installDir: path.dirname(execPath),
    silent: useSilent,
  });
  fileSystem.writeFileSync(scriptPath, scriptContent, 'utf8');
  const child = spawnImpl(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  child?.unref?.();
  return {
    launched: true,
    silent: useSilent,
    scriptPath,
    installerPath,
  };
}

module.exports = {
  MAX_INSTALLER_BYTES,
  installerFileName,
  releaseDownloadUrl,
  parseSha256Sums,
  isInstalledApp,
  buildUpdateScript,
  downloadAndVerifyUpdate,
  launchUpdateInstaller,
};
