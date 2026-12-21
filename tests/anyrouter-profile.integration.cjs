// Offline replica of the visible profile controls. Real hidden Chrome tabs, no real accounts.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { ChromeProfiles, findChrome } = require('../app/chrome.cjs');
const { readProfile } = require('../app/anyrouter-profile.cjs');

test('AnyRouter profile: only click the matching card once and require an explicit current result',
  { skip: !findChrome(), timeout: 60000 }, async t => {
    let mode, clicks, wrong, routes;
    const server = http.createServer((req, res) => {
      routes.push(req.url);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/clicked') { clicks++; res.end('ok'); return; }
      if (req.url === '/wrong') { wrong++; res.end('ok'); return; }
      if (mode === 'expired' && req.url === '/profile') { res.writeHead(302, { Location: '/login' }); res.end(); return; }
      if (req.url === '/login') { res.end('<main>请先登录</main>'); return; }
      if (mode === 'challenge') { res.end('<main id="challenge-form">请完成安全验证</main>'); return; }
      if (mode === 'limited') { res.end('<main>429 Too Many Requests</main>'); return; }
      if (req.url === '/api/user/self' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: { id: 7, quota: clicks > 0 ? 62500000 : 50000000 } }));
        return;
      }
      if (req.url === '/api/user/checkin' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        const checked = mode === 'proof-done' ? true : mode === 'proof-invalid' ? 'false' : false;
        setTimeout(() => res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: checked } } })), 150);
        return;
      }
      if (mode === 'stale-balance-after-click') {
        const balanceText = clicks > 0 ? '$125.00' : '$100.00';
        const done = clicks > 0;
        res.end(`<!doctype html><meta charset=utf-8><main>
          <div>用户 ID 7</div>
          <section><div>当前余额</div><div id="bal">${balanceText}</div></section>
          <section data-slot="card"><header><strong>每日签到</strong>
          <button id="action" ${done ? 'disabled' : ''}>${done ? '已签到' : '立即签到'}</button></header></section></main>
          <script>
            fetch('/api/user/self', { headers: { 'New-Api-User': '7' }, cache: 'no-store' }).then(r => r.json());
            const btn = document.querySelector('#action');
            if (btn && !btn.disabled) btn.onclick = function() {
              fetch('/clicked'); this.disabled = true; this.textContent = '已签到';
            };
          </script>`);
        return;
      }
      if (mode.startsWith('proof-') || mode === 'rendered-click') {
        res.end(`<!doctype html><meta charset=utf-8><main>用户 ID 7
          <section data-slot="card"><header><strong>每日签到</strong><button id="action">立即签到</button></header></section></main>
          <script>const attach = () => document.querySelector('#action').onclick=function(){fetch('/clicked'); this.disabled=true; this.textContent='已签到'};
            ${mode === 'rendered-click' ? 'requestAnimationFrame(attach)' : 'attach()'};
            ${mode.startsWith('proof-') && mode !== 'proof-missing' ? "fetch('/api/user/checkin',{cache:'no-store'}).then(r=>r.json())" : ''};</script>`);
        return;
      }
      if (mode.startsWith('layout-')) {
        const done = mode === 'layout-already';
        const css = mode === 'layout-transparent-button' ? 'style="opacity:0"' :
          mode === 'layout-hidden-button' ? 'hidden' : mode === 'layout-inert-button' ? 'inert' : '';
        res.end(`<!doctype html><meta charset=utf-8>
          <style>.enter{opacity:0}@media(max-width:900px){.desktop-grid{display:none}}</style>
          <main class="enter"><div data-slot="card">用户 ID 7</div><div class="desktop-grid enter">
            <div data-slot="card"><p>设置</p><button onclick="fetch('/wrong')">立即签到</button></div>
            <div data-slot="card" ${mode === 'layout-transparent-card' ? 'style="opacity:0"' : ''}>
              <div><button aria-expanded="false"><h3>每日签到</h3><span id="badge">${done ? '已签到' : ''}</span></button>
              <button id="action" ${css} ${done ? 'disabled' : ''}>${done ? '已签到' : '立即签到'}</button></div>
            </div></div></main><script>
            requestAnimationFrame(() => document.querySelectorAll('.enter').forEach(el => el.style.opacity='1'));
            document.querySelector('#action').onclick=function(){fetch('/clicked'); this.disabled=true;
              this.textContent='已签到'; document.querySelector('#badge').textContent='已签到'};
          </script>`);
        return;
      }
      // Completed layout from the report: a badge by the title, today's reward,
      // and a separate disabled button. Neither the reward nor the calendar is proof by itself.
      if (mode.startsWith('card-')) {
        const title = mode === 'card-duplicates' ? '<strong>每日签到</strong>' : '每日签到';
        const badge = '<span><svg aria-hidden="true"></svg>已签到</span>';
        const doneButton = '<button disabled>已签到</button>';
        const readyButton = '<button id="go">立即签到</button>';
        const doneHeader = mode === 'card-duplicates' ? `${title}${badge}<p>今天 +$25</p>${doneButton}`
          : `<h3>${title} ${badge}</h3><p>今天 +$25</p>${doneButton}`;
        const initial = mode === 'card-after-click' ? `<h3>每日签到</h3>${readyButton}`
          : mode === 'card-conflict' ? `<div><strong>每日签到</strong>${badge}</div>${readyButton}`
          : mode === 'card-reward-only' ? '<h3>每日签到</h3><p>今天 +$25</p>' : doneHeader;
        res.end(`<!doctype html><meta charset=utf-8><main><div>用户 ID ${mode === 'card-wrong-id' ? 8 : 7}</div>
          <section><div id="head">${initial}</div><div>累计签到 3 <span>已签到</span></div></section></main>
          <script>document.querySelector('#go')?.addEventListener('click', () => {
            fetch('/clicked'); document.querySelector('#head').innerHTML = ${JSON.stringify(doneHeader)};
          });</script>`);
        return;
      }
      const label = mode === 'already' ? '今日已签到' : '立即签到';
      const afterClick = mode === 'success' ? `this.innerText='已签到'` : mode === 'toast' ? `document.querySelector('[role=status]').innerText='签到成功，获得额度'` : '';
      const button = `<button ${mode === 'disabled' ? 'disabled' : ''} onclick="fetch('/clicked');${afterClick}"><span>${label}</span></button>`;
      res.end(`<!doctype html><html><meta charset=utf-8><body><main><div>测试账号 <span>用户 ID</span> <b>${mode === 'mismatch' ? 8 : 7}</b></div>
        <section><h3>设置</h3><button onclick="fetch('/wrong')">立即签到</button></section>
        <section data-slot="card"><header><div><strong>每日签到</strong><p>每日签到可获得随机额度奖励</p></div>
        ${mode === 'missing' ? '' : button}</header><div>累计签到 6 本月获得 $1 <span>已签到</span></div></section></main>
        <div role=status>${mode === 'stale' ? '签到成功！' : ''}</div></body></html>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const account = { id: '11111111-1111-1111-1111-111111111111', siteUrl: origin, siteUserId: 7 };
    const qa = path.resolve(__dirname, '..', '.qa-background-checkin');
    fs.mkdirSync(qa, {recursive: true});
    const local = fs.mkdtempSync(path.join(qa, 'any-profile-'));
    const profiles = new ChromeProfiles(local, () => ({ proxyMode: 'direct' }));
    let keeper;
    try {
      keeper = await profiles.page(account, true, { background: true });
      keeper.runtime.background = false; // Reuse this headless runtime as a user-owned window.
      profiles.save(account.id, keeper.runtime);
      for (const [scenario, status, count] of [
        ['success', 'success', 1], ['toast', 'success', 1], ['already', 'already', 0],
        ['mismatch', 'login', 0], ['expired', 'login', 0], ['challenge', 'challenge', 0], ['limited', 'rateLimited', 0],
        ['card-duplicates', 'already', 0], ['card-embedded-title', 'already', 0], ['card-after-click', 'success', 1],
        ['card-conflict', 'unknown', 0], ['card-reward-only', 'unknown', 0], ['card-wrong-id', 'login', 0],
        ['layout-already', 'already', 0], ['layout-ready', 'success', 1], ['layout-transparent-button', 'unknown', 0],
        ['layout-transparent-card', 'unknown', 0], ['layout-hidden-button', 'unknown', 0], ['layout-inert-button', 'unknown', 0],
        ['proof-pending', 'success', 1], ['proof-done', 'already', 0], ['proof-invalid', 'unknown', 0],
        ['proof-readonly', 'unknown', 0], ['proof-missing', 'unknown', 0],
        ['missing', 'unknown', 0], ['disabled', 'unknown', 0], ['stale', 'unknown', 1], ['no-confirmation', 'unknown', 1],
      ]) {
        await t.test(scenario, async () => {
          mode = scenario; clicks = wrong = 0; routes = [];
          const confirmed = [];
          const result = await profiles.checkProfile({ ...account, uncertainSubmission: mode.startsWith('proof-') }, {
            canContinue: () => true, profileReadOnly: mode === 'proof-readonly', timeout: 1400,
            onResult: value => confirmed.push(value.status) });
          assert.equal(result.status, status, JSON.stringify(result));
          assert.equal(clicks, count); assert.equal(wrong, 0);
          assert.equal(!!result.uncertainSubmission, (count === 1 && status === 'unknown') || mode === 'proof-readonly');
          assert.deepEqual(confirmed, ['success','already'].includes(status) ? [status] : []);
          assert.equal(routes.filter(url => url.startsWith('/api/')).length,
            mode.startsWith('proof-') && mode !== 'proof-missing' ? 1 : 0, 'only the website loads its status, not the helper');
          assert.equal(profiles.hiddenTargets.size, 0);
          assert.equal(await keeper.connection.evaluate('location.href'), 'about:blank');
        });
      }
      await t.test('open matching profile gets the real click without reloading or closing the tab', async () => {
        mode = 'rendered-click'; clicks = wrong = 0; routes = [];
        await keeper.connection.call('Page.navigate', { url: `${origin}/profile` });
        const stamp = await keeper.connection.evaluate('performance.timeOrigin');
        const result = await profiles.checkProfile(account, { canContinue: () => true, timeout: 1800, onResult() {} });
        assert.equal(result.status, 'success'); assert.equal(clicks, 1);
        assert.equal(await keeper.connection.evaluate('performance.timeOrigin'), stamp);
        assert.equal(await keeper.connection.evaluate('document.querySelector("#action").textContent'), '已签到');
      });
      await t.test('stale profile balance after check-in refreshes via /api/user/self without reloading /profile', async () => {
        mode = 'stale-balance-after-click'; clicks = wrong = 0; routes = [];
        await keeper.connection.call('Page.navigate', { url: `${origin}/profile` });
        await new Promise(resolve => setTimeout(resolve, 250));
        const stamp = await keeper.connection.evaluate('performance.timeOrigin');
        const profileLoadsBefore = routes.filter(u => u === '/profile').length;
        const result = await profiles.checkProfile(account, { canContinue: () => true, timeout: 4000, onResult() {} });
        assert.equal(result.status, 'success');
        assert.equal(clicks, 1);
        assert.equal(result.balance, 125);
        assert.equal(await keeper.connection.evaluate('performance.timeOrigin'), stamp);
        assert.equal(await keeper.connection.evaluate('document.querySelector("#bal").textContent'), '$100.00');
        assert.equal(routes.filter(u => u === '/profile').length, profileLoadsBefore + 1);
        assert.ok(routes.filter(u => u === '/api/user/self').length >= 2);
      });
      await t.test('without a user window the owned headless tab runs animation frames and clicks once', async () => {
        mode = 'rendered-click'; clicks = wrong = 0; routes = [];
        const other = { ...account, id: '22222222-2222-2222-2222-222222222222' };
        const result = await profiles.checkProfile(other, { canContinue: () => true, timeout: 2200, onResult() {} });
        assert.equal(result.status, 'success'); assert.equal(clicks, 1);
        assert.equal(await profiles.current(other.id), null);
      });
      // Even a perfect copy of the controls cannot authorize actions at a different origin.
      mode = 'success'; clicks = 0; routes = [];
      await keeper.connection.call('Page.navigate', { url: `${origin}/profile` });
      const view = await readProfile(keeper.connection, 'https://anyrouter.top', 7, 'click');
      assert.equal(view.kind, 'login'); assert.equal(clicks, 0);
    } finally {
      keeper?.connection.close();
      try { await profiles.remove(account); } finally { await new Promise(resolve => server.close(resolve)); }
    }
  });
