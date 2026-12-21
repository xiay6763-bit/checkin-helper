// Real browser fallback against localhost only, with fresh disposable profiles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { ChromeProfiles, findChrome } = require('../app/chrome.cjs');
const { CheckinService } = require('../app/checkin.cjs');

test(
  'real API fallback stays headless, imports refreshed cookies before exit, and preserves an existing tab',
  { skip: !findChrome(), timeout: 45000 },
  async () => {
    const root = path.resolve(__dirname, '..', '.qa-background-checkin', `run-${Date.now()}`);
    fs.mkdirSync(root, { recursive: true });
    const requests = [],
      launches = [];
    let needsLogin = false;
    const server = http.createServer((req, res) => {
      requests.push({
        path: req.url,
        method: req.method,
        userAgent: req.headers['user-agent'],
      });
      if (req.url === '/api/status') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: { linuxdo_oauth: true } }));
        return;
      }
      if (req.url === '/api/user/self') {
        res.setHeader('Content-Type', 'application/json');
        if (needsLogin) {
          res.statusCode = 401;
          res.end('{}');
          return;
        }
        res.end(JSON.stringify({ success: true, data: { id: 7 } }));
        return;
      }
      if (req.url === '/api/user/checkin') {
        assert.equal(req.method, 'POST');
        assert.ok(req.headers.cookie?.includes('sid=local-fixture'));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Set-Cookie', 'sid=local-fixture; Path=/; HttpOnly');
      res.end('<!doctype html><title>Local background test</title><main>Local test<button>Login</button></main>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const account = {
      id: '11111111-1111-1111-1111-111111111111',
      siteUserId: 7,
      siteUrl: origin,
    };
    const profiles = new ChromeProfiles(
      root,
      () => ({ proxyMode: 'direct' }),
      findChrome(),
      (exe, args, options) => {
        launches.push({ args, options });
        return spawn(exe, args, options);
      },
    );
    let imported = false;
    const api = {
      check: async () => ({
        self: {
          status: 200,
          contentType: 'text/html',
          body: '<html>Verify</html>',
        },
        close() {},
      }),
      invalidate() {},
      import: async (_account, snapshot) => {
        assert.ok(snapshot.cookies.some((cookie) => cookie.name === 'sid'));
        assert.ok(snapshot.userAgent);
        assert.ok(!snapshot.userAgent.includes('HeadlessChrome'));
        assert.equal(snapshot.userAgent, requests[0].userAgent);
        assert.ok(await profiles.current(account.id), 'snapshot must be imported before browser exit');
        imported = true;
        return true;
      },
    };
    try {
      const result = await new CheckinService(api, profiles).run(account);
      assert.equal(result.result.status, 'success');
      assert.equal(imported, true);
      assert.equal(await profiles.current(account.id), null);
      assert.equal(profiles.hiddenTargets.size, 0);
      assert.ok(
        launches.every(
          ({ args, options }) =>
            args.includes('--headless=new') && args.at(-1) === 'about:blank' && options.windowsHide,
        ),
      );
      assert.ok(launches.every(({ args }) => !args.includes('--new-window') && !args.includes('--start-maximized')));
      assert.equal(requests.filter((req) => req.method === 'POST').length, 1);
      assert.ok(requests.every((req) => !req.userAgent.includes('HeadlessChrome')));

      // Keep a tab open in the same real browser. Mark it as an interactive runtime
      // so the fallback must reuse it and dispose only the hidden check-in target.
      const visible = await profiles.page(account, true, { background: true });
      visible.runtime.background = false;
      profiles.save(account.id, visible.runtime);
      await visible.connection.call('Page.navigate', {
        url: `${origin}/kept-tab`,
      });
      const visibleId = visible.info.id,
        launchCount = launches.length;
      const check = await profiles.check(account);
      assert.equal(visible.runtime.targetId, visibleId);
      assert.equal(await visible.connection.evaluate('location.pathname'), '/kept-tab');
      assert.equal(launches.length, launchCount);
      await check.close();
      assert.ok(await profiles.current(account.id));
      assert.equal(profiles.hiddenTargets.size, 0);
      assert.equal(await visible.connection.evaluate('location.pathname'), '/kept-tab');

      account.verificationEndpoint = '/api/user/self';
      await visible.connection.call('Page.navigate', {url: `${origin}/api/user/self`});
      for (let i = 0; i < 30; i++) {
        if (await visible.connection.evaluate("location.pathname==='/api/user/self' && document.readyState==='complete'")) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const verifiedDocument = await profiles.loginStatus(account);
      assert.equal(verifiedDocument.ready, true);
      assert.equal(verifiedDocument.verificationCompleted, true);
      assert.ok(verifiedDocument.marker.startsWith('verification:'));
      delete account.verificationEndpoint;
      await visible.connection.call('Page.navigate', {url: `${origin}/kept-tab`});
      needsLogin = true;
      const pending = await new CheckinService(api, profiles).run(account);
      assert.equal(pending.result.status, 'login');
      assert.match(pending.result.message, /打开 Chrome/);
      assert.equal(await visible.connection.evaluate('location.pathname'), '/kept-tab');
      assert.equal(launches.length, launchCount);
      assert.equal(profiles.hiddenTargets.size, 0);
      visible.connection.close();
      fs.writeFileSync(
        path.join(root, 'result.json'),
        JSON.stringify({
          ok: true,
          launches: launches.length,
          posts: 1,
          foregroundTabPreserved: true,
        }),
      );
    } finally {
      await profiles.remove(account);
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
