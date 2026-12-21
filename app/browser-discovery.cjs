'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const versions = new Map();

const BROWSER_PREFERENCES = Object.freeze(['chrome', 'edge']);

const BROWSER_SPECS = Object.freeze({
  chrome: Object.freeze({
    id: 'chrome',
    label: 'Chrome',
    fullName: 'Google Chrome',
    exeName: 'chrome.exe',
    profileDirName: 'chrome-profiles',
    relativePaths: Object.freeze([['Google', 'Chrome', 'Application', 'chrome.exe']]),
  }),
  edge: Object.freeze({
    id: 'edge',
    label: 'Edge',
    fullName: 'Microsoft Edge',
    exeName: 'msedge.exe',
    profileDirName: 'edge-profiles',
    relativePaths: Object.freeze([['Microsoft', 'Edge', 'Application', 'msedge.exe']]),
  }),
});

function coerceBrowserId(value) {
  return value === 'edge' ? 'edge' : 'chrome';
}

function normalizeBrowserPreference(value) {
  const normalized = value === undefined || value === null || value === '' ? 'chrome' : String(value);
  if (!BROWSER_PREFERENCES.includes(normalized)) throw new Error('请选择有效的浏览器。');
  return normalized;
}

function browserSpec(browserId) {
  return BROWSER_SPECS[coerceBrowserId(browserId)];
}

function browserLabel(browserId) {
  return browserSpec(browserId).label;
}

function browserIdFromExecutable(executable) {
  return path.basename(String(executable || '')).toLowerCase() === 'msedge.exe' ? 'edge' : 'chrome';
}

function findBrowserExecutable(browserId, { env = process.env, fileSystem = fs } = {}) {
  const spec = browserSpec(browserId);
  const roots =
    spec.id === 'edge'
      ? [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean)
      : [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    for (const segments of spec.relativePaths) candidates.push(path.join(root, ...segments));
  }
  for (const directory of (env.PATH || '').split(path.delimiter).filter(Boolean))
    candidates.push(path.join(directory, spec.exeName));
  return candidates.find((file) => fileSystem.existsSync(file));
}

function findChrome(options) {
  return findBrowserExecutable('chrome', options);
}

function findEdge(options) {
  return findBrowserExecutable('edge', options);
}

function detectInstalledBrowsers(options) {
  return {
    chrome: findChrome(options) || '',
    edge: findEdge(options) || '',
  };
}

function resolveBrowser(preference = 'chrome', options) {
  const id = coerceBrowserId(preference);
  const executable = findBrowserExecutable(id, options);
  return executable ? { ...browserSpec(id), executable } : null;
}

function missingBrowserError(preference = 'chrome') {
  if (preference === 'edge') return '未找到 Microsoft Edge，请先安装 Edge，或在「设置」切换为 Chrome。';
  return '未找到 Google Chrome，请先安装 Chrome，或在「设置」切换为 Edge。';
}

function majorVersionFromApplicationDir(executable, fileSystem = fs) {
  try {
    const entries = fileSystem.readdirSync(path.dirname(executable), { withFileTypes: true });
    const majors = new Set();
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry.name;
      const match = name.match(/^(\d+)\.\d+\.\d+\.\d+(?:\.manifest)?$/i);
      if (match) majors.add(match[1]);
    }
    // Use the fast filesystem path only when there is a single unambiguous major
    // version. During an in-place upgrade with two versions present, fall
    // back to reading the executable's ProductVersion directly.
    return majors.size === 1 ? [...majors][0] : '';
  } catch {
    return '';
  }
}

async function majorVersionFromExecutable(executable, runFile = execute) {
  const { stdout } = await runFile(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-Item -LiteralPath $env:CHECKIN_BROWSER_PATH).VersionInfo.ProductVersion',
    ],
    {
      env: { ...process.env, CHECKIN_BROWSER_PATH: executable },
      windowsHide: true,
      timeout: 8000,
    },
  );
  return stdout.trim().match(/^(\d+)\./)?.[1] || '';
}

async function browserUserAgent(executable, { browserId, fileSystem = fs, runFile = execute } = {}) {
  const resolvedId = browserId === 'edge' || browserId === 'chrome' ? browserId : browserIdFromExecutable(executable);
  const stat = fileSystem.statSync(executable);
  const key = `${resolvedId}:${executable}:${stat.mtimeMs}:${stat.size}`;
  if (versions.has(key)) return versions.get(key);
  const major =
    majorVersionFromApplicationDir(executable, fileSystem) ||
    (await majorVersionFromExecutable(executable, runFile));
  if (!major) throw new Error(`无法读取 ${browserLabel(resolvedId)} 版本，请检查安装后重试。`);
  const baseUa = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  const ua = resolvedId === 'edge' ? `${baseUa} Edg/${major}.0.0.0` : baseUa;
  versions.set(key, ua);
  return ua;
}

module.exports = {
  coerceBrowserId,
  normalizeBrowserPreference,
  browserSpec,
  browserLabel,
  browserIdFromExecutable,
  findChrome,
  findEdge,
  detectInstalledBrowsers,
  resolveBrowser,
  missingBrowserError,
  browserUserAgent,
  chromeUserAgent: browserUserAgent,
  majorVersionFromApplicationDir,
};
