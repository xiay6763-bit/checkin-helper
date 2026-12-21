'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { ChromeProfiles, findChrome } = require('../app/chrome.cjs');

test(
  'stopping a real headless request promptly closes its hidden target and owned Chrome',
  { skip: !findChrome(), timeout: 20000 },
  async () => {
    let ready;
    const started = new Promise((resolve) => {
      ready = resolve;
    });
    const server = http.createServer((req, res) => {
      if (req.url === '/api/user/self') {
        ready();
        return;
      }
      if (req.url === '/api/status') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: {} }));
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><main>Local cancellation test<button>Account</button></main>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const account = {
      id: '11111111-1111-1111-1111-111111111111',
      siteUrl: `http://127.0.0.1:${server.address().port}`,
    };
    const root = path.resolve(__dirname, '..', '.qa-background-checkin', `cancellation-${Date.now()}`);
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }));
    const controller = new AbortController();
    try {
      const request = profiles.check(account, { signal: controller.signal });
      const rejected = assert.rejects(request, (error) => error.code === 'OPEN_CANCELLED');
      await started;
      const at = Date.now();
      controller.abort();
      await rejected;
      assert.ok(Date.now() - at < 5000, 'cancellation should not wait for the 20-second request timeout');
      assert.equal(await profiles.current(account.id), null);
      assert.equal(profiles.hiddenTargets.size, 0);
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await profiles.remove(account);
    }
  },
);
