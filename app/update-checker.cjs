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
  };
  let inflight = null;

  function state() {
    return { ...info };
  }

  function releaseUrl() {
    return safeReleaseUrl(info.url);
  }

  function apply(next) {
    const changed =
      info.available !== next.available ||
      info.version !== next.version ||
      info.url !== next.url;
    info = next;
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
    if (!inflight) {
      inflight = runCheck().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  return { state, releaseUrl, check };
}

module.exports = {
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
