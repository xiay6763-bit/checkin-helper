// Real Chrome against a local website fixture: password authentication, browser
// restart and repairing a completed account must preserve cookies and identity.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { findChrome } = require('../app/chrome.cjs');

// Only the fixture substitutes its loopback origin for the production HTTPS
// allowlist. The credential validation and login implementation remain intact.
const passwordPath = path.resolve(__dirname, '../app/password-login.cjs');
const passwordModule = new Module(passwordPath, module);
passwordModule.filename = passwordPath;
passwordModule.paths = Module._nodeModulePaths(path.dirname(passwordPath));
const passwordRequire = passwordModule.require.bind(passwordModule);
passwordModule.require = (name) => {
  if (name !== './login-credentials.cjs') return passwordRequire(name);
  const real = passwordRequire(name);
  return { ...real, validateLoginInput: (account, input) => real.validateLoginInput({ ...account, siteUrl: 'https://agentrouter.org' }, input) };
};
passwordModule._compile(fs.readFileSync(passwordPath, 'utf8'), passwordPath);
const reloginPath = path.resolve(__dirname, '../app/chrome-relogin.cjs');
const reloginModule = new Module(reloginPath, module);
reloginModule.filename = reloginPath;
reloginModule.paths = Module._nodeModulePaths(path.dirname(reloginPath));
const reloginRequire = reloginModule.require.bind(reloginModule);
reloginModule.require = (name) => (name === './password-login.cjs' ? passwordModule.exports : reloginRequire(name));
reloginModule._compile(fs.readFileSync(reloginPath, 'utf8'), reloginPath);
const chromePath = path.resolve(__dirname, '../app/chrome.cjs');
const chromeModule = new Module(chromePath, module);
chromeModule.filename = chromePath;
chromeModule.paths = Module._nodeModulePaths(path.dirname(chromePath));
const chromeRequire = chromeModule.require.bind(chromeModule);
chromeModule.require = (name) => (name === './chrome-relogin.cjs' ? reloginModule.exports : chromeRequire(name));
chromeModule._compile(fs.readFileSync(chromePath, 'utf8'), chromePath);
const { ChromeProfiles } = chromeModule.exports;

test('password login and reopening a completed account synchronize its real Chrome frontend state',
  { skip: !findChrome(), timeout: 60000 }, async () => {
    const root = path.resolve(__dirname, '..', '.qa-background-checkin', `session-sync-${Date.now()}`);
    const hits = [], errors = [];
    let selfId = 7, challenge = false;
    const server = http.createServer((req, res) => {
      hits.push({ method: req.method, path: req.url });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/status') return res.end('{"success":true,"data":{}}');
      if (req.url === '/api/user/self') {
        if (challenge) {
          res.setHeader('Content-Type', 'text/html');
          return res.end('<html><body><main>AliyunCaptcha fixture</main></body></html>');
        }
        if (!req.headers.cookie?.includes('sid=fixture')) {
          res.statusCode = 401;
          return res.end('{"success":false,"message":"未登录"}');
        }
        return res.end(JSON.stringify({ success: true, data: { id: selfId, username: 'fixture', role: 1 } }));
      }
      if (req.url === '/api/user/login?turnstile=') {
        let body = '';
        req.on('data', (part) => { body += part; });
        req.on('end', () => {
          try {
            assert.equal(req.method, 'POST');
            assert.deepEqual(JSON.parse(body), { username: 'fixture', password: 'fixture-password' });
            res.setHeader('Set-Cookie', 'sid=fixture; HttpOnly; Path=/; Max-Age=2592000');
            res.end('{"success":true,"data":{"id":7}}');
          } catch (error) { errors.push(error.message); res.statusCode = 500; res.end('{}'); }
        });
        return;
      }
      if (req.url === '/favicon.ico') { res.statusCode = 204; return res.end(); }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><main><button>Fixture account</button></main><script>
        if(location.pathname==='/console' && !JSON.parse(localStorage.getItem('user') || 'null')?.id)
          location.replace('/login');
      </script>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const account = {
      id: '11111111-1111-1111-1111-111111111111', siteUserId: 7,
      siteUrl: `http://127.0.0.1:${server.address().port}`, username: 'fixture',
    };
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }));
    const originalPage = profiles.page.bind(profiles);
    profiles.page = (a, launch = true, options = {}) => originalPage(a, launch, { ...options, background: true });
    const waitPath = async (connection, expected) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          if (await connection.evaluate(`location.pathname===${JSON.stringify(expected)} && document.readyState==='complete'`)) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail(`page did not reach ${expected}`);
    };
    try {
      const login = await profiles.autoRelogin(account, {
        credentials: { username: 'fixture', password: 'fixture-password' },
        canContinue: () => true,
      });
      assert.equal(login.autoRelogin, true);
      await login.close();
      assert.equal(await profiles.current(account.id), null, 'the background browser was closed');
      await profiles.open(account, undefined, { inspectOnly: true, syncSession: true });
      let page = await profiles.page(account, false);
      try {
        await waitPath(page.connection, '/console');
        assert.equal(await page.connection.evaluate("JSON.parse(localStorage.getItem('user')).id"), 7);
        const before = hits.filter((hit) => hit.path === '/api/user/self').length;
        await page.connection.evaluate("localStorage.removeItem('user')");
        page.connection.close();
        await profiles.open(account, undefined, { inspectOnly: true, syncSession: true });
        page = await profiles.page(account, false);
        await waitPath(page.connection, '/console');
        assert.equal(await page.connection.evaluate("JSON.parse(localStorage.getItem('user')).id"), 7);
        assert.equal(hits.filter((hit) => hit.path === '/api/user/self').length, before + 1);
        challenge = true;
        await page.connection.evaluate("localStorage.removeItem('user')");
        page.connection.close();
        await assert.rejects(
          profiles.open(account, undefined, { inspectOnly: true, syncSession: true }),
          (error) => error.code === 'WEBSITE_SESSION_UNAVAILABLE' && error.status === 'challenge',
        );
        page = await profiles.page(account, false);
        await waitPath(page.connection, '/api/user/self');
        assert.equal(await page.connection.evaluate("localStorage.getItem('user')"), null);
        challenge = false; // The fixture now represents completed website verification.
        page.connection.close();
        await profiles.open(account, undefined, { inspectOnly: true, syncSession: true });
        page = await profiles.page(account, false);
        await waitPath(page.connection, '/console');
        assert.equal(await page.connection.evaluate("JSON.parse(localStorage.getItem('user')).id"), 7);
        selfId = 8;
        await page.connection.evaluate("localStorage.removeItem('user')");
        page.connection.close();
        await assert.rejects(
          profiles.open(account, undefined, { inspectOnly: true, syncSession: true }),
          (error) => error.code === 'WEBSITE_SESSION_UNAVAILABLE' && error.status === 'login',
        );
        page = await profiles.page(account, false);
        await waitPath(page.connection, '/login');
        assert.equal(await page.connection.evaluate("localStorage.getItem('user')"), null);
      } finally { page.connection.close(); }
      assert.equal(hits.filter((hit) => hit.path.startsWith('/api/user/login')).length, 1);
      assert.equal(hits.filter((hit) => /logout|\/api\/log|checkin|sign_in/.test(hit.path)).length, 0);
      assert.deepEqual(errors, []);
      fs.mkdirSync(path.resolve(__dirname, '..', '.artifacts', 'latest-check'), { recursive: true });
      fs.writeFileSync(path.resolve(__dirname, '..', '.artifacts', 'latest-check', 'website-session-sync.json'),
        JSON.stringify({ ok: true, browserRestart: true, repairedMissingCache: true, verificationPageOpened: true, recoveredAfterVerification: true, rejectedWrongIdentity: true, loginRequests: 1, rewardRequests: 0 }, null, 2));
    } finally {
      await profiles.remove(account);
      await new Promise((resolve) => server.close(resolve));
    }
  });
