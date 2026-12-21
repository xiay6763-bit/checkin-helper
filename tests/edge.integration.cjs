// Local Microsoft Edge integration only; no website login, CAPTCHA or real accounts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { ChromeProfiles, findEdge } = require('../app/chrome.cjs');

test(
  'real Microsoft Edge isolates accounts in edge-profiles, runs headless hidden check, exports Edge session and removes cleanly',
  { skip: !findEdge(), timeout: 45000 },
  async () => {
    const workspace = path.resolve(__dirname, '..');
    const qaRoot = path.resolve(workspace, '.qa-edge');
    const dataDir = path.join(qaRoot, `run-${Date.now()}`);
    fs.mkdirSync(dataDir, { recursive: true });
    const fixture = http.createServer((req, res) => {
      if (req.url === '/api/status') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: { linuxdo_oauth: true, quota_per_unit: 500000 } }));
      } else if (req.url === '/api/user/self') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: { id: 7, username: 'edge-user' } }));
      } else if (req.url === '/api/user/checkin') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, message: '签到成功' }));
      } else if (req.url === '/console') {
        res.writeHead(302, { Location: '/login' });
        res.end();
      } else {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><title>Edge test</title><main><h1>Edge test</h1><button>Login</button></main>');
      }
    });
    await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    const fixtureUrl = `http://127.0.0.1:${fixture.address().port}`;
    const getSettings = () => ({ proxyMode: 'direct', browser: 'edge' });
    const profiles = new ChromeProfiles(dataDir, getSettings);
    const a = { id: '11111111-1111-1111-1111-111111111111', siteUrl: fixtureUrl, siteUserId: 7 };
    const b = { id: '22222222-2222-2222-2222-222222222222', siteUrl: fixtureUrl, siteUserId: 8 };
    try {
      const checkA = await profiles.check(a);
      try {
        assert.equal(checkA.self.status, 200);
        const submit = await checkA.submit(7);
        assert.equal(submit.status, 200);
        const exported = await checkA.exportSession();
        assert.equal(exported.siteUrl, fixtureUrl);
        assert.match(exported.userAgent, /Edg\/\d+\./);
        assert.ok(!exported.userAgent.includes('Headless'));
      } finally {
        await checkA.close();
      }
      assert.equal(fs.existsSync(path.join(dataDir, 'edge-profiles', a.id)), true);
      assert.equal(fs.existsSync(path.join(dataDir, 'chrome-profiles', a.id)), false);

      // Account B stays completely isolated in its own edge-profiles folder.
      const checkB = await profiles.check(b);
      try {
        assert.equal(checkB.self.status, 200);
      } finally {
        await checkB.close();
      }
      assert.equal(fs.existsSync(path.join(dataDir, 'edge-profiles', b.id)), true);

      // Verify foreground open, login config preload, maximization, and background check reuse on real Edge.
      await profiles.open(a);
      const visiblePage = await profiles.page(a, false);
      try {
        assert.equal(await visiblePage.connection.evaluate("JSON.parse(localStorage.getItem('status')).linuxdo_oauth"), true);
        const win = await visiblePage.connection.call('Browser.getWindowForTarget', { targetId: visiblePage.info.id });
        assert.equal(win.bounds.windowState, 'maximized');
      } finally {
        visiblePage.connection.close();
      }

      const bgWhileOpen = await profiles.check(a);
      try {
        assert.equal(bgWhileOpen.self.status, 200);
        assert.equal(profiles.hiddenTargets.size, 1);
      } finally {
        await bgWhileOpen.close();
      }
      assert.equal(profiles.hiddenTargets.size, 0);

      await profiles.remove(a);
      await profiles.remove(b);
      assert.equal(fs.existsSync(path.join(dataDir, 'edge-profiles', a.id)), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'edge-profiles', b.id)), false);
    } finally {
      for (const account of [a, b]) await profiles.remove(account).catch(() => {});
      await new Promise((resolve) => fixture.close(resolve));
      const resolved = path.resolve(dataDir);
      if (path.dirname(resolved) !== qaRoot || !resolved.startsWith(workspace + path.sep))
        throw new Error('Unexpected cleanup path');
      await fs.promises.rm(qaRoot, {
        recursive: true,
        force: true,
        maxRetries: 15,
        retryDelay: 150,
      });
    }
  },
);
