// Local Chrome integration only; no website login, CAPTCHA or real accounts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { ChromeProfiles, findChrome, loadLoginConfig, waitForConsolePage } = require('../app/chrome.cjs');

test(
  'real Chrome keeps two accounts isolated, reconnects after app restart, and cleans up only its profiles',
  { skip: !findChrome(), timeout: 45000 },
  async () => {
    const workspace = path.resolve(__dirname, '..');
    const qaRoot = path.resolve(workspace, '.qa-chrome');
    const dataDir = path.join(qaRoot, `run-${Date.now()}`);
    fs.mkdirSync(dataDir, { recursive: true });
    let statusRequests = 0,
      invalidStatus = false,
      limitedStatus = false,
      apiHits = 0;
    const fixture = http.createServer((req, res) => {
      if (req.url === '/api/status') {
        apiHits++;
        if (limitedStatus) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html>403 Sorry, you have been blocked. Denied by http_ratelimit');
        } else if (invalidStatus || statusRequests++ === 0) {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            invalidStatus
              ? '<!doctype html>Configuration not ready'
              : '<!doctype html><script>location.reload()</script>',
          );
        } else {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: true, data: { linuxdo_oauth: true } }));
        }
      } else {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>Local browser test</title>Local browser test<button>Login</button>');
      }
    });
    await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    const fixtureUrl = `http://127.0.0.1:${fixture.address().port}`;
    const children = [];
    const launch = (exe, args, options) => {
      // Maximization is a visible-window behavior; this isolated fixture is headless.
      const localArgs = [
        ...args.slice(0, -1).filter((arg) => arg !== '--start-maximized'),
        '--headless=new',
        fixtureUrl,
      ];
      const child = spawn(exe, localArgs, {
        ...options,
        detached: false,
        windowsHide: true,
      });
      children.push(child);
      return child;
    };
    const getSettings = () => ({ proxyMode: 'direct' });
    const profiles = new ChromeProfiles(dataDir, getSettings, findChrome(), launch);
    const a = { id: '11111111-1111-1111-1111-111111111111', siteUrl: fixtureUrl },
      b = { id: '22222222-2222-2222-2222-222222222222', siteUrl: fixtureUrl };
    try {
      for (const [account, value] of [
        [a, 'account-a'],
        [b, 'account-b'],
      ]) {
        const page = await profiles.page(account);
        try {
          await page.connection.call('Page.navigate', { url: fixtureUrl });
          for (let attempt = 0; attempt < 40; attempt++) {
            try {
              if (
                await page.connection.evaluate(
                  `location.origin === ${JSON.stringify(fixtureUrl)} && document.readyState === 'complete'`,
                )
              )
                break;
            } catch {}
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          await page.connection.evaluate(`localStorage.setItem('profile-test',${JSON.stringify(value)})`);
        } finally {
          page.connection.close();
        }
      }
      for (const [account, value] of [
        [a, 'account-a'],
        [b, 'account-b'],
      ]) {
        const page = await profiles.page(account);
        try {
          assert.equal(await page.connection.evaluate("localStorage.getItem('profile-test')"), value);
        } finally {
          page.connection.close();
        }
      }
      assert.notEqual((await profiles.current(a.id)).port, (await profiles.current(b.id)).port);
      const restored = new ChromeProfiles(dataDir, getSettings, findChrome(), () =>
        assert.fail('existing profile relaunched'),
      );
      assert.equal((await restored.ensure(a)).browserPath, (await profiles.current(a.id)).browserPath);
      const configPage = await restored.page(a);
      try {
        await loadLoginConfig(configPage.connection, fixtureUrl);
        assert.equal(await configPage.connection.evaluate('location.pathname'), '/api/status');
        assert.equal(
          await configPage.connection.evaluate('JSON.parse(document.body.innerText).data.linuxdo_oauth'),
          true,
        );
        assert.equal(
          await configPage.connection.evaluate("JSON.parse(localStorage.getItem('status')).linuxdo_oauth"),
          true,
        );
        assert.equal(await configPage.connection.evaluate("localStorage.getItem('profile-test')"), 'account-a');
        assert.ok(statusRequests >= 2);
        const warmedHits = apiHits;
        await configPage.connection.evaluate("localStorage.removeItem('status')");
        await loadLoginConfig(configPage.connection, fixtureUrl);
        assert.equal(
          await configPage.connection.evaluate("JSON.parse(localStorage.getItem('status')).linuxdo_oauth"),
          true,
        );
        assert.equal(apiHits, warmedHits, 'ready public document should not be requested again');
        const previousTime = await configPage.connection.evaluate('performance.timeOrigin');
        await configPage.connection.call('Page.navigate', {
          url: `${fixtureUrl}/console`,
        });
        await waitForConsolePage(configPage.connection, fixtureUrl, previousTime);
        assert.equal(await configPage.connection.evaluate('location.pathname'), '/console');
        invalidStatus = true;
        await configPage.connection.call('Page.navigate', { url: fixtureUrl });
        await new Promise((resolve) => setTimeout(resolve, 200));
        await assert.rejects(
          loadLoginConfig(configPage.connection, fixtureUrl, 400),
          (error) => error.code === 'LOGIN_CONFIG_UNAVAILABLE',
        );
        invalidStatus = false;
        limitedStatus = true;
        await configPage.connection.call('Page.navigate', { url: fixtureUrl });
        await new Promise((resolve) => setTimeout(resolve, 200));
        await assert.rejects(
          loadLoginConfig(configPage.connection, fixtureUrl),
          (error) => error.code === 'RATE_LIMITED',
        );
        const hits = apiHits;
        await assert.rejects(
          loadLoginConfig(configPage.connection, fixtureUrl),
          (error) => error.code === 'RATE_LIMITED',
        );
        assert.equal(apiHits, hits);
        limitedStatus = false;
      } finally {
        configPage.connection.close();
      }
      const returned = await restored.check(a);
      assert.equal(returned.self.status, 200);
      await returned.close();
      await restored.remove(a);
      const second = await restored.page(b);
      try {
        assert.equal(await second.connection.evaluate("localStorage.getItem('profile-test')"), 'account-b');
      } finally {
        second.connection.close();
      }
    } finally {
      for (const account of [a, b]) await profiles.remove(account).catch(() => {});
      for (const child of children) if (child.exitCode === null) child.kill();
      await new Promise((resolve) => fixture.close(resolve));
      const resolved = path.resolve(dataDir);
      if (path.dirname(resolved) !== qaRoot || !resolved.startsWith(workspace + path.sep))
        throw new Error('Unexpected cleanup path');
      await fs.promises.rm(resolved, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
);
