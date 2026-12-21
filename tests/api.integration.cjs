const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ChromeProfiles, findChrome } = require('../app/chrome.cjs');
const { SITE } = require('../app/core.cjs');
const workspace = path.resolve(__dirname, '..');
const qaRoot = path.join(workspace, '.qa-api');
const account = { id: '11111111-1111-1111-1111-111111111111' };

test(
  'real Chrome exports only official cookies in the background, closes its own process, and preserves the profile',
  { timeout: 45000 },
  async () => {
    const root = path.join(qaRoot, `chrome-${Date.now()}`);
    fs.mkdirSync(root, { recursive: true });
    const launches = [];
    const launch = (exe, args, options) => {
      launches.push({ args, options });
      return spawn(exe, args, options);
    };
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }), findChrome(), launch);
    try {
      const page = await profiles.page(account, true, { background: true });
      try {
        assert.equal(await page.connection.evaluate('location.href'), 'about:blank');
        await page.connection.call('Network.setCookie', {
          url: SITE,
          name: 'qa_cookie',
          value: 'fixture',
          expires: Date.now() / 1000 + 3600,
        });
        await page.connection.call('Network.setCookie', {
          url: 'https://connect.linux.do',
          name: 'provider_cookie',
          value: 'fixture',
        });
      } finally {
        page.connection.close();
      }
      const snapshot = await profiles.exportSession(account, {
        background: true,
      });
      assert.ok(snapshot.userAgent);
      assert.ok(snapshot.cookies.some((cookie) => cookie.name === 'qa_cookie'));
      assert.ok(!snapshot.cookies.some((cookie) => cookie.name === 'provider_cookie'));
      assert.equal(await profiles.current(account.id), null);
      const second = await profiles.exportSession(account, {
        background: true,
      });
      assert.ok(second.cookies.some((cookie) => cookie.name === 'qa_cookie'));
      assert.equal(launches.length, 2);
      assert.ok(
        launches.every(
          ({ args, options }) =>
            args.includes('--headless=new') && args.at(-1) === 'about:blank' && options.windowsHide,
        ),
      );
      fs.writeFileSync(
        path.join(root, 'result.json'),
        JSON.stringify({ ok: true, backgroundLaunches: launches.length }),
      );
    } finally {
      await profiles.closeBackground(account);
    }
  },
);

test(
  'real Electron sends isolated session cookies and retains them after a process restart',
  { timeout: 45000 },
  async () => {
    const root = path.join(qaRoot, `electron-${Date.now()}`);
    fs.mkdirSync(root, { recursive: true });
    // A packaged executable always runs its resources/app, even when a script is
    // supplied on the command line. Give the fixture its own runtime and entrypoint.
    const installed = path.join(workspace, '签到助手'),
      runtime = path.join(root, 'runtime');
    fs.mkdirSync(path.join(runtime, 'locales'), { recursive: true });
    fs.mkdirSync(path.join(runtime, 'resources', 'app'), { recursive: true });
    for (const item of fs.readdirSync(installed, { withFileTypes: true }))
      if (item.isFile() && item.name !== 'README.md') {
        fs.linkSync(path.join(installed, item.name), path.join(runtime, item.name));
      }
    for (const name of fs.readdirSync(path.join(installed, 'locales')))
      fs.linkSync(path.join(installed, 'locales', name), path.join(runtime, 'locales', name));
    fs.writeFileSync(
      path.join(runtime, 'resources', 'app', 'package.json'),
      JSON.stringify({
        name: 'checkin-api-qa',
        version: '1.0.0',
        main: 'main.cjs',
      }),
    );
    fs.writeFileSync(
      path.join(runtime, 'resources', 'app', 'main.cjs'),
      `require(${JSON.stringify(path.join(__dirname, 'api-electron-fixture.cjs'))});`,
    );
    const exe = path.join(runtime, '签到助手.exe');
    for (const phase of [1, 2]) {
      const child = spawn(exe, [`--qa-root=${root}`, `--qa-phase=${phase}`], {
        windowsHide: true,
        stdio: 'ignore',
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('Electron fixture timed out'));
        }, 20000);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const report = JSON.parse(fs.readFileSync(path.join(root, `phase-${phase}.json`), 'utf8'));
      assert.equal(report.ok, true, `phase ${phase}: ${report.error}`);
    }
  },
);
