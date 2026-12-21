// A real, visible Chrome window against a local fixture, with a fresh profile.
// This covers the foreground path that headless cookie tests cannot exercise.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const { loginRewardEndpoint, classifyLoginReward } = require('../app/login-reward.cjs');

test('adding and reopening an account loads its login options in real visible Chrome', { timeout: 45000 }, async () => {
  const workspace = path.resolve(__dirname, '..'),
    qaRoot = path.join(workspace, '.qa-open');
  const root = path.join(qaRoot, `visible-${Date.now()}`);
  fs.mkdirSync(root, { recursive: true });
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/api/status') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, data: { linuxdo_oauth: true } }));
      return;
    }
    if (req.url === '/api/user/logout') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (req.url === '/api/user/self') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, data: { id: 7 } }));
      return;
    }
    if (req.url.startsWith('/api/log/self?')) {
      assert.equal(req.method, 'GET');
      assert.equal(req.headers['new-api-user'], '7');
      assert.ok(req.headers.cookie?.includes('sid=fixture'));
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          success: true,
          data: {
            total: 1,
            items: [
              {
                user_id: 7,
                type: 4,
                created_at: Math.floor(Date.now() / 1000),
                content: '每日签到成功，增加额度 ＄1.00 额度',
              },
            ],
          },
        }),
      );
      return;
    }
    if (req.url === '/console') {
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><head><title>签到助手 · 本地窗口测试</title></head><body><main><h1>本地测试登录页</h1><button>Linux DO 登录（测试）</button></main></body></html>',
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const filename = path.resolve(__dirname, '../app/chrome.cjs'),
    mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const normalRequire = mod.require.bind(mod);
  mod.require = (name) =>
    name === './core.cjs' ? { ...require('../app/core.cjs'), SITE: origin } : normalRequire(name);
  mod._compile(fs.readFileSync(filename, 'utf8'), filename);
  const { ChromeProfiles, findChrome } = mod.exports;
  const launches = [];
  const launch = (exe, args, options) => {
    launches.push(args);
    return spawn(exe, args, { ...options, windowsHide: true });
  };
  const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }), findChrome(), launch);
  const account = {
    id: '11111111-1111-1111-1111-111111111111',
    siteUrl: origin,
  };
  try {
    await profiles.open(account);
    let page = await profiles.page(account, false);
    try {
      assert.equal(await page.connection.evaluate('location.pathname'), '/login');
      assert.equal(await page.connection.evaluate("JSON.parse(localStorage.getItem('status')).linuxdo_oauth"), true);
      assert.equal(
        (
          await page.connection.call('Browser.getWindowForTarget', {
            targetId: page.info.id,
          })
        ).bounds.windowState,
        'maximized',
      );
    } finally {
      page.connection.close();
    }
    const count = hits.filter((url) => url === '/api/status').length;
    await profiles.open(account);
    assert.equal(hits.filter((url) => url === '/api/status').length, count);
    assert.equal(launches.length, 1);
    assert.ok(!launches[0].some((arg) => arg.startsWith('--headless')));
    page = await profiles.page(account, false);
    try {
      await page.connection.call('Network.setCookie', {
        url: origin,
        name: 'sid',
        value: 'fixture',
      });
      await page.connection.call('Network.setCookie', {
        url: 'https://github.com',
        name: 'qa-provider',
        value: 'fixture',
      });
      await page.connection.evaluate("localStorage.setItem('user',JSON.stringify({id:7}))");
    } finally {
      page.connection.close();
    }
    const check = await profiles.check(account);
    try {
      const reward = await check.loginReward(7, new Date());
      assert.equal(classifyLoginReward(reward, 7).status, 'already');
      assert.ok(hits.includes(loginRewardEndpoint()));
    } finally {
      await check.close();
    }
    page = await profiles.page(account, false);
    try {
      assert.equal(
        await page.connection.evaluate('location.pathname'),
        '/login',
        'background check must not navigate the foreground tab',
      );
      assert.equal(await page.connection.evaluate("JSON.parse(localStorage.getItem('user')).id"), 7);
      assert.equal(launches.length, 1, 'background check reuses an open profile without creating another window');
      assert.equal(profiles.hiddenTargets.size, 0);
    } finally {
      page.connection.close();
    }
    const prompt = await profiles.relogin(account);
    assert.equal(prompt.marker, '');
    page = await profiles.page(account, false);
    try {
      assert.equal(await page.connection.evaluate('location.pathname'), '/login');
      assert.equal(await page.connection.evaluate("localStorage.getItem('user')"), null);
      const siteCookies = await page.connection.call('Network.getCookies', {
        urls: [origin],
      });
      const providerCookies = await page.connection.call('Network.getCookies', { urls: ['https://github.com'] });
      assert.ok(!siteCookies.cookies.some((cookie) => cookie.name === 'sid'));
      assert.ok(providerCookies.cookies.some((cookie) => cookie.name === 'qa-provider'));
    } finally {
      page.connection.close();
    }
    fs.writeFileSync(
      path.join(root, 'result.json'),
      JSON.stringify({
        ok: true,
        launches: launches.length,
        configRequests: count,
      }),
    );
  } catch (error) {
    fs.writeFileSync(
      path.join(root, 'result.json'),
      JSON.stringify({
        ok: false,
        error: error.message,
        method: error.method,
        protocolCode: error.protocolCode,
      }),
    );
    throw error;
  } finally {
    await profiles.remove(account);
    await new Promise((resolve) => server.close(resolve));
  }
});
