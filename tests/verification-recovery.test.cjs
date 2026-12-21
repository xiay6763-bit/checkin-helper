'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');
const { classifyResponse } = require('../app/core.cjs');
const { ChromeProfiles } = require('../app/chrome.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const account = { ...existingAccount, siteUrl: 'https://agentrouter.org', checkinMode: 'relogin', loginProvider: 'github' };
const response = data => ({status:200, contentType:'application/json', body:JSON.stringify({success:true,data})});
const self = () => response({id:account.siteUserId, github_id:'fixture-github'});
const html = {status:200, contentType:'text/html', body:'<html><script>var appkey="CF_APP_WAF";</script></html>'};
const reward = found => response({total:found?1:0,items:found?[{user_id:account.siteUserId,type:4,created_at:Date.parse(day+'T00:00:00Z')/1000,content:'每日签到成功，增加额度 $1'}]:[]});

test('Aliyun HTML at HTTP 200 identifies manual verification and preserves the protected self endpoint', async () => {
  assert.match(classifyResponse(html).message, /滑块验证/);
  const check = () => ({self:html, close(){}});
  const service = new CheckinService({check:async()=>check(),invalidate(){}}, {
    check:async()=>check(),
    autoRelogin:()=>assert.fail('must not log out or attempt OAuth through a CAPTCHA'),
    loginStatus:async()=>null,
  });
  const outcome = await service.run(account);
  assert.equal(outcome.result.status, 'challenge');
  assert.equal(outcome.result.verificationEndpoint, '/api/user/self');
  assert.match(outcome.result.message, /滑块验证/);
});

test('opening a saved verification result shows the protected page without logging out', async () => {
  const h = await fixture({version:2, accounts:[{...account,status:'challenge',pendingRelogin:true,verificationEndpoint:'/api/user/self'}]});
  await h.call('open', {id:account.id});
  assert.deepEqual(JSON.parse(JSON.stringify(h.openOptions)), [{verificationEndpoint:'/api/user/self'}]);
  assert.equal(h.saved.accounts[0].pendingRelogin, true);
  assert.equal(h.saved.accounts[0].lastSuccessDay, undefined);
});

test('verification completion resumes the full reward check and automatic GitHub login, never counting verification as a login', async () => {
  let logins = 0;
  const h = await fixture({
    version:2,
    accounts:[{...account,status:'challenge',pendingRelogin:true,verificationEndpoint:'/api/user/self'}],
    api:async()=>({self:self(),loginReward:async()=>reward(false),close(){}}),
    autoRelogin:async()=>{
      logins++;
      return {self:self(),autoRelogin:true,loginProvider:'github',loginReward:async()=>reward(true),close(){}};
    },
  });
  await h.call('open', {id:account.id});
  h.model.status = {ready:true,marker:'verification:200',verificationCompleted:true};
  await h.tickWatch();
  await h.drain();
  assert.equal(logins, 1);
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].verificationEndpoint, undefined);
});

test('invalid verification destinations are discarded during state recovery', async () => {
  for (const endpoint of ['https://evil.test', '/api/user/logout', '/api/user/self?redirect=evil']) {
    const h = await fixture({version:2, accounts:[{...account,status:'challenge',verificationEndpoint:endpoint}]});
    assert.equal((await h.view()).accounts[0].verificationEndpoint, undefined);
  }
});

test('only a completed JSON document on the exact protected endpoint resumes checking', async () => {
  const places = [
    {origin:account.siteUrl,pathname:'/api/user/self',body:'<html>请按住滑块</html>',ready:'complete',resume:false},
    {origin:'https://github.com',pathname:'/api/user/self',body:'{"success":true}',ready:'complete',resume:false},
    {origin:account.siteUrl,pathname:'/api/user/logout',body:'{"success":true}',ready:'complete',resume:false},
    {origin:account.siteUrl,pathname:'/api/user/self',body:'{"success":true}',ready:'loading',resume:false},
    {origin:account.siteUrl,pathname:'/api/user/self',body:'{"success":false,"message":"user ID mismatch"}',ready:'complete',resume:true},
  ];
  for (const place of places) {
    const navigations = [];
    const profiles = new ChromeProfiles('unused', ()=>({proxyMode:'direct'}));
    profiles.page = async()=>({connection:{
      evaluate:async expression=>vm.runInNewContext(expression, {
        location:place,
        document:{readyState:place.ready,body:{innerText:place.body}},
        performance:{timeOrigin:200},
      }),
      call:async(method,params)=>{navigations.push({method,params});return {};},
      close(){},
    }});
    const status = await profiles.loginStatus({...account,verificationEndpoint:'/api/user/self'});
    assert.equal(status.ready, place.resume);
    assert.equal(navigations.length, place.resume?1:0);
    if (place.resume) {
      assert.equal(status.verificationCompleted, true);
      assert.equal(navigations[0].params.url, account.siteUrl+'/console');
    }
  }
});

test('a reward endpoint slider challenge preserves the exact log endpoint for opening and completion detection', async () => {
  const { loginRewardEndpoint } = require('../app/login-reward.cjs');
  const now = new Date(`${day}T04:54:53Z`);
  const expectedEndpoint = loginRewardEndpoint(now);
  const check = () => ({ self: self(), loginReward: async () => html, close() {} });
  const service = new CheckinService(
    { check: async () => check(), invalidate() {} },
    { check: async () => check(), autoRelogin: () => assert.fail('must not relogin on challenge'), loginStatus: async () => null },
    { now: () => now },
  );
  const outcome = await service.run(account);
  assert.equal(outcome.result.status, 'unknown');
  assert.equal(outcome.result.verificationRequired, true);
  assert.equal(outcome.result.verificationEndpoint, expectedEndpoint);

  const h = await fixture({
    version: 2,
    accounts: [{ ...account, status: 'unknown', verificationRequired: true, verificationEndpoint: expectedEndpoint }],
  });
  assert.equal((await h.view()).accounts[0].verificationEndpoint, expectedEndpoint);
  await h.call('open', { id: account.id });
  assert.deepEqual(JSON.parse(JSON.stringify(h.openOptions)), [{ verificationEndpoint: expectedEndpoint }]);

  const navigations = [];
  const profiles = new ChromeProfiles('unused', () => ({ proxyMode: 'direct' }));
  const parsed = new URL(account.siteUrl + expectedEndpoint);
  profiles.page = async () => ({
    connection: {
      evaluate: async (expression) =>
        vm.runInNewContext(expression, {
          location: { origin: account.siteUrl, pathname: parsed.pathname, search: parsed.search },
          document: { readyState: 'complete', body: { innerText: '{"success":true,"data":{"total":0,"items":[]}}' } },
          performance: { timeOrigin: 300 },
        }),
      call: async (method, params) => {
        navigations.push({ method, params });
        return {};
      },
      close() {},
    },
  });
  const status = await profiles.loginStatus({ ...account, verificationEndpoint: expectedEndpoint });
  assert.equal(status.ready, true);
  assert.equal(status.verificationCompleted, true);
  assert.equal(navigations[0].params.url, account.siteUrl + '/console');
});

test('a site verification challenge skips remaining same-site queued accounts in the current batch without blocking other sites or manual retry', async () => {
  const second = { ...account, id: '22222222-2222-2222-2222-222222222222', name: 'second', siteUserId: 10 };
  const other = { ...existingAccount, id: '33333333-3333-3333-3333-333333333333', name: 'other', siteUrl: 'https://example.org', siteUserId: 11 };
  const calls = [];
  let allowSecond = false;
  const h = await fixture({
    accounts: [account, second, other],
    api: async (a) => {
      calls.push(a.id);
      if (a.id === account.id) return { self: html, loginReward: async () => html, close() {} };
      if (a.id === second.id && allowSecond)
        return {
          self: response({ id: a.siteUserId }),
          loginReward: async () =>
            response({
              total: 1,
              items: [
                {
                  user_id: a.siteUserId,
                  type: 4,
                  created_at: Date.parse(day + 'T00:00:00Z') / 1000,
                  content: '每日签到成功，增加额度 $1',
                },
              ],
            }),
          close() {},
        };
      return { self: response({ id: a.siteUserId }), submit: async () => response({}), close() {} };
    },
    check: async (a) => {
      if (a.id === account.id) return { self: html, loginReward: async () => html, close() {} };
      return { self: response({ id: a.siteUserId }), submit: async () => response({}), close() {} };
    },
  });
  await h.call('checkAll');
  await h.drain();
  const state = await h.view();
  assert.ok(calls.includes(account.id));
  assert.ok(!calls.includes(second.id));
  assert.ok(calls.includes(other.id));
  assert.equal(state.batch.challengeSkipped, 1);
  assert.equal(state.accounts[1].status, 'idle');
  assert.equal(state.accounts[1].message, '');
  assert.equal(state.accounts[1].coolingDown, false);
  assert.equal(state.accounts[2].lastSuccessDay, day);

  allowSecond = true;
  await h.call('check', { id: second.id });
  await h.drain();
  assert.equal((await h.view()).accounts[1].lastSuccessDay, day);
});

test('AgentRouter browser fallback loads /api/status directly instead of booting the full SPA twice', async () => {
  const navigations = [];
  const profiles = new ChromeProfiles('unused', () => ({ proxyMode: 'direct' }));
  profiles.hiddenPage = async () => ({
    runtime: { background: true },
    info: { id: 'hidden' },
    connection: {
      call: async (method, params) => {
        if (method === 'Page.navigate') navigations.push(params.url);
        return {};
      },
      evaluate: async (expression) => {
        if (expression.includes('ready:document.readyState'))
          return { origin: account.siteUrl, url: `${account.siteUrl}/api/status`, ready: 'complete' };
        if (expression.includes('RATE_LIMIT_RE') || expression.includes('ACCESS_BLOCKED')) return null;
        if (expression.includes('/api/user/self')) return self();
        if (expression.includes('quota_per_unit')) return 500000;
        return null;
      },
      close() {},
    },
  });
  const result = await profiles.check(account);
  assert.deepEqual(navigations, [`${account.siteUrl}/api/status`]);
  assert.equal(result.self.status, 200);
  await result.close();
});
