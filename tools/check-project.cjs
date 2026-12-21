'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const failures = [];
const fail = (message) => failures.push(message);

function listCodeFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...listCodeFiles(full));
    else if (/\.(?:cjs|js)$/.test(entry.name)) result.push(full);
  }
  return result;
}

// 1. Syntax check all app, tools and test JS/CJS files.
const codeFiles = [
  ...listCodeFiles(path.join(root, 'app')),
  ...listCodeFiles(path.join(root, 'tests')),
  ...listCodeFiles(path.join(root, 'tools')),
];
for (const file of codeFiles) {
  const source = fs.readFileSync(file, 'utf8');
  try {
    new vm.Script(source, { filename: file });
  } catch (error) {
    fail(`Syntax error in ${path.relative(root, file)}: ${error.message}`);
  }
}

// 2. Verify every $('id') in renderer.js exists in index.html.
const html = fs.readFileSync(path.join(root, 'app/index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'app/renderer.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(root, 'app/main.cjs'), 'utf8');

const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const referencedIds = new Set([...renderer.matchAll(/\$\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]));
for (const id of referencedIds) {
  if (!htmlIds.has(id)) fail(`app/renderer.js references missing HTML id #${id}`);
}

// 3. Verify every IPC action called from renderer.js is handled in main.cjs.
const handledActions = new Set([...mainSource.matchAll(/case\s+'([^']+)'\s*:/g)].map((m) => m[1]));
const calledActions = new Set([
  ...[...renderer.matchAll(/\bcall\(\s*'([^']+)'/g)].map((m) => m[1]),
  ...[...renderer.matchAll(/window\.helper\.call\(\s*'([^']+)'/g)].map((m) => m[1]),
]);
for (const action of calledActions) {
  if (!handledActions.has(action)) fail(`app/renderer.js calls unhandled IPC action '${action}'`);
}

// 4. Verify DEFAULT_SITE_PRESETS in renderer.js matches SITE_PRESETS in sites.cjs.
const { SITE_PRESETS } = require('../app/sites.cjs');
const presetMatch = renderer.match(/const DEFAULT_SITE_PRESETS = (\[[\s\S]*?\n\]);/);
if (!presetMatch) {
  fail('Could not locate DEFAULT_SITE_PRESETS in app/renderer.js');
} else {
  const rendererPresets = vm.runInNewContext(presetMatch[1]);
  if (JSON.stringify(rendererPresets) !== JSON.stringify(SITE_PRESETS)) {
    fail('DEFAULT_SITE_PRESETS in app/renderer.js has drifted from SITE_PRESETS in app/sites.cjs');
  }
}

// 5. Verify package.json and electron-runtime.json integrity.
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const runtime = JSON.parse(fs.readFileSync(path.join(root, 'electron-runtime.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(pkg.version || '')) fail(`Invalid package.json version: ${pkg.version}`);
if (pkg.productName !== '签到助手') fail(`Unexpected package.json productName: ${pkg.productName}`);
if (!/^[a-fA-F0-9]{64}$/.test(runtime.sha256 || '')) fail('Invalid electron-runtime.json sha256');

if (failures.length) {
  console.error(`Project static checks failed (${failures.length}):`);
  for (const item of failures) console.error(`  - ${item}`);
  process.exit(1);
}

console.log(
  `Project static checks passed: ${codeFiles.length} JS/CJS files, ${referencedIds.size} DOM IDs, ${calledActions.size} IPC actions, ${SITE_PRESETS.length} site presets.`,
);
