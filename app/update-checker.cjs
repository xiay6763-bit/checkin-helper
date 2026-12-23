'use strict';

const RELEASE_REPO = 'xiay6763-bit/checkin-helper';
const RELEASES_URL = `https://github.com/${RELEASE_REPO}/releases`;
const LATEST_RELEASE_WEB = `${RELEASES_URL}/latest`;
const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
const DEFAULT_TIMEOUT_MS = 10000;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(candidate, current) {
  return Boolean(parseVersion(candidate) && parseVersion(current) && compareVersions(candidate, current) > 0);
}

function safeReleaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return RELEASES_URL;
  try {
    const parsed = new URL(value.trim());
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'github.com' &&
      (parsed.pathname === `/${RELEASE_REPO}/releases` ||
        parsed.pathname.startsWith(`/${RELEASE_REPO}/releases/`))
    ) {
      return parsed.href;
    }
  } catch {}
  return RELEASES_URL;
}

function tagFromReleaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return '';
    const prefix = `/${RELEASE_REPO}/releases/tag/`;
    if (!parsed.pathname.startsWith(prefix)) return '';
    return decodeURIComponent(parsed.pathname.slice(prefix.length).split('/')[0] || '');
  } catch {
    return '';
  }
}

function releaseTagUrl(tag) {
  return tag ? safeReleaseUrl(`${RELEASES_URL}/tag/${encodeURIComponent(tag)}`) : RELEASES_URL;
}

function createUpdateChecker({
  currentVersion = '',
  fetchImpl,
  installImpl = null,
  webUrl = LATEST_RELEASE_WEB,
  apiUrl = LATEST_RELEASE_API,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  onChange = () => {},
} = {}) {
  const normalizedCurrent = parseVersion(currentVersion)?.join('.') || '';
  let info = {
    available: false,
    version: '',
    currentVersion: normalizedCurrent,
    url: RELEASES_URL,
    checkedAt: '',
    status: 'idle',
    progress: null,
    error: '',
  };
  let inflight = null;
  let inflightInstall = null;
  let installAbortController = null;

  function state() {
    return { ...info };
  }

  function releaseUrl() {
    return safeReleaseUrl(info.url);
  }

  function apply(next) {
    const merged = { ...info, ...next };
    const changed =
      info.available !== merged.available ||
      info.version !== merged.version ||
      info.url !== merged.url ||
      info.status !== merged.status ||
      info.progress !== merged.progress ||
      info.error !== merged.error;
    info = merged;
    if (changed) onChange(state());
  }

  async function fetchEndpoint(url, accept, signal) {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: accept,
        'User-Agent': `checkin-helper/${normalizedCurrent}`,
      },
      signal,
    });
    if (response.status === 404) {
      return { ok: true, none: true };
    }
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (payload && typeof payload === 'object') {
      if (payload.draft === true || payload.prerelease === true) {
        return { ok: true, none: true };
      }
      const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
      if (tag) {
        const htmlUrl = typeof payload.html_url === 'string' ? payload.html_url : releaseTagUrl(tag);
        return { ok: true, tag, htmlUrl };
      }
    }
    const redirectedTag = tagFromReleaseUrl(response.url);
    if (redirectedTag) {
      return { ok: true, tag: redirectedTag, htmlUrl: response.url };
    }
    if (typeof response.url === 'string' && response.url.replace(/\/+$/, '') === RELEASES_URL) {
      return { ok: true, none: true };
    }
    return { ok: false, error: 'unexpected response' };
  }

  async function runCheck() {
    if (typeof fetchImpl !== 'function' || !normalizedCurrent) {
      return { ...state(), checked: false, error: 'unavailable' };
    }
    const endpoints = [];
    if (webUrl) endpoints.push({ url: webUrl, accept: 'application/json' });
    if (apiUrl && apiUrl !== webUrl) endpoints.push({ url: apiUrl, accept: 'application/vnd.github+json' });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let lastError = 'network error';
    try {
      for (const endpoint of endpoints) {
        let outcome;
        try {
          outcome = await fetchEndpoint(endpoint.url, endpoint.accept, controller.signal);
        } catch (error) {
          lastError = String(error?.message || error || 'network error');
          if (controller.signal.aborted) break;
          continue;
        }
        if (!outcome.ok) {
          lastError = outcome.error || lastError;
          continue;
        }
        const checkedAt = new Date(now()).toISOString();
        if (outcome.none) {
          apply({
            available: false,
            version: '',
            currentVersion: normalizedCurrent,
            url: RELEASES_URL,
            checkedAt,
          });
          return { ...state(), checked: true };
        }
        const latestParts = parseVersion(outcome.tag);
        const latestVersion = latestParts ? latestParts.join('.') : '';
        const available = isNewerVersion(latestVersion, normalizedCurrent);
        apply({
          available,
          version: available ? latestVersion : '',
          currentVersion: normalizedCurrent,
          url: available ? safeReleaseUrl(outcome.htmlUrl) : RELEASES_URL,
          checkedAt,
        });
        return { ...state(), checked: true };
      }
      return {
        ...state(),
        checked: false,
        error: lastError,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function check() {
    if (info.status !== 'idle') {
      return Promise.resolve({ ...state(), checked: true });
    }
    if (!inflight) {
      inflight = runCheck().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  function abort() {
    if (installAbortController && (info.status === 'downloading' || info.status === 'verifying')) {
      installAbortController.abort(new Error('软件正在退出，已取消更新下载。'));
    }
  }

  function install() {
    if (inflightInstall) return inflightInstall;
    if (typeof installImpl !== 'function') {
      return Promise.reject(new Error('当前环境不支持软件内自动更新。'));
    }
    inflightInstall = (async () => {
      if (!info.available || !info.version) {
        const checked = await check();
        if (!checked.checked) {
          throw new Error('暂无法连接 GitHub 检查更新，请稍后重试。');
        }
        if (!info.available || !info.version) {
          return { ...state(), started: false, upToDate: true };
        }
      }
      const targetVersion = info.version;
      const controller = new AbortController();
      installAbortController = controller;
      apply({ status: 'downloading', progress: 0, error: '' });
      try {
        const outcome = await installImpl({
          version: targetVersion,
          currentVersion: normalizedCurrent,
          signal: controller.signal,
          onProgress: ({ stage, progress } = {}) => {
            if (controller.signal.aborted) return;
            const nextStatus = stage === 'verifying' ? 'verifying' : stage === 'installing' ? 'installing' : 'downloading';
            const nextProgress = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : null;
            apply({ status: nextStatus, progress: nextProgress, error: '' });
          },
        });
        apply({ status: 'installing', progress: 100, error: '' });
        return { ...state(), started: true, ...(outcome && typeof outcome === 'object' ? outcome : {}) };
      } catch (error) {
        const message = String(error?.message || error || '更新失败，请稍后重试。');
        apply({ status: 'idle', progress: null, error: controller.signal.aborted ? '' : message });
        throw error;
      } finally {
        if (installAbortController === controller) installAbortController = null;
      }
    })().finally(() => {
      inflightInstall = null;
    });
    return inflightInstall;
  }

  return { state, releaseUrl, check, install, abort };
}

module.exports = {
  RELEASE_REPO,
  RELEASES_URL,
  LATEST_RELEASE_WEB,
  LATEST_RELEASE_API,
  parseVersion,
  compareVersions,
  isNewerVersion,
  safeReleaseUrl,
  tagFromReleaseUrl,
  createUpdateChecker,
};
