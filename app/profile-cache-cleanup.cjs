'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Keep Default/Cache and Default/Code Cache so Chrome does not cold-download
// and recompile site frontend bundles on every background check-in.
const PROFILE_CACHE_DIRS = Object.freeze([
  ['BrowserMetrics'],
  ['optimization_guide_model_store'],
  ['OptimizationGuideModelsManifest'],
  ['EdgeOptimizationGuideModelsManifest'],
  ['OptimizationHints'],
  ['Safe Browsing'],
  ['SmartScreen'],
  ['Nurturing'],
  ['extensions_crx_cache'],
  ['component_crx_cache'],
  ['GPUPersistentCache'],
  ['GrShaderCache'],
  ['ShaderCache'],
  ['Default', 'GPUCache'],
  ['Default', 'DawnWebGPUCache'],
  ['Default', 'DawnGraphiteCache'],
  ['Default', 'Service Worker', 'CacheStorage'],
  ['Default', 'Service Worker', 'ScriptCache'],
]);

const PROFILE_ROOTS = Object.freeze([
  Object.freeze({ dirName: 'chrome-profiles', browserId: 'chrome' }),
  Object.freeze({ dirName: 'edge-profiles', browserId: 'edge' }),
]);

const PROFILE_CACHE_FILES = Object.freeze([
  ['CrashpadMetrics.pma'],
  ['CrashpadMetrics-active.pma'],
]);

const LEGACY_PARTITION_RE = /^anyrouter-([a-zA-Z0-9_-]{8,80})$/;
const API_PARTITION_RE = /^checkin-api-([a-zA-Z0-9_-]{8,80})$/;

function resolveInside(root, ...segments) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...segments);
  const rel = path.relative(base, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('目标路径超出允许目录。');
  }
  return target;
}

async function safeRemove(target, root, fileSystem = fs) {
  const resolved = resolveInside(root, path.relative(path.resolve(root), target));
  let stat;
  try {
    stat = await fileSystem.promises.lstat(resolved);
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    return 'skipped';
  }
  if (stat.isSymbolicLink()) return 'skipped';
  try {
    await fileSystem.promises.rm(resolved, {
      recursive: stat.isDirectory(),
      force: true,
      maxRetries: 2,
      retryDelay: 50,
    });
    return 'removed';
  } catch {
    return 'skipped';
  }
}

async function pruneProfileCache(profileDir, { fileSystem = fs } = {}) {
  const result = { removed: 0, skipped: 0 };
  if (!profileDir || typeof profileDir !== 'string') return result;
  const base = path.resolve(profileDir);
  let stat;
  try {
    stat = await fileSystem.promises.lstat(base);
  } catch {
    return result;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return result;

  const targets = [
    ...PROFILE_CACHE_DIRS.map((segments) => resolveInside(base, ...segments)),
    ...PROFILE_CACHE_FILES.map((segments) => resolveInside(base, ...segments)),
  ];
  const outcomes = await Promise.all(targets.map((target) => safeRemove(target, base, fileSystem)));
  for (const outcome of outcomes) {
    if (outcome === 'removed') result.removed++;
    else if (outcome === 'skipped') result.skipped++;
  }
  return result;
}

async function pruneDataDirStorage(
  dataDir,
  { activeAccountIds = null, isProfileActive = async () => false, fileSystem = fs } = {},
) {
  const summary = {
    profilesCleaned: 0,
    profilesSkipped: 0,
    partitionsRemoved: 0,
    removed: 0,
    skipped: 0,
  };
  if (!dataDir || typeof dataDir !== 'string') return summary;
  const base = path.resolve(dataDir);

  const checkActive = async (id, browserId) => {
    try {
      return Boolean(await isProfileActive(id, browserId));
    } catch {
      return true;
    }
  };

  for (const { dirName, browserId } of PROFILE_ROOTS) {
    const profilesRoot = resolveInside(base, dirName);
    try {
      const rootStat = await fileSystem.promises.lstat(profilesRoot);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        const entries = await fileSystem.promises.readdir(profilesRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (await checkActive(entry.name, browserId)) {
            summary.profilesSkipped++;
            continue;
          }
          const dir = resolveInside(profilesRoot, entry.name);
          const res = await pruneProfileCache(dir, { fileSystem });
          summary.removed += res.removed;
          summary.skipped += res.skipped;
          if (res.removed > 0) summary.profilesCleaned++;
        }
      }
    } catch {
      // Missing or unreadable browser profile directory is safe to ignore.
    }
  }

  const activeSet =
    activeAccountIds && (Array.isArray(activeAccountIds) || activeAccountIds instanceof Set)
      ? new Set([...activeAccountIds].filter((id) => typeof id === 'string' && id.length > 0))
      : null;

  if (activeSet && activeSet.size > 0) {
    const partitionsRoot = resolveInside(base, 'Partitions');
    try {
      const partStat = await fileSystem.promises.lstat(partitionsRoot);
      if (!partStat.isSymbolicLink() && partStat.isDirectory()) {
        const entries = await fileSystem.promises.readdir(partitionsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const legacyMatch = LEGACY_PARTITION_RE.exec(entry.name);
          const apiMatch = API_PARTITION_RE.exec(entry.name);
          const shouldRemove =
            Boolean(legacyMatch) || (Boolean(apiMatch) && !activeSet.has(apiMatch[1]) && !(await checkActive(apiMatch[1])));
          if (!shouldRemove) continue;
          const target = resolveInside(partitionsRoot, entry.name);
          const outcome = await safeRemove(target, partitionsRoot, fileSystem);
          if (outcome === 'removed') {
            summary.partitionsRemoved++;
            summary.removed++;
          } else if (outcome === 'skipped') {
            summary.skipped++;
          }
        }
      }
    } catch {
      // Missing or unreadable Partitions directory is safe to ignore.
    }
  }

  return summary;
}

module.exports = {
  pruneProfileCache,
  pruneDataDirStorage,
};
