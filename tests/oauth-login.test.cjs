const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loginProvider, authorizationUrl, resumeOAuth } = require('../app/oauth-login.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const { pageRequestScript } = require('../app/page-request.cjs');
const account = {
  id: '11111111-1111-1111-1111-111111111111',
  siteUrl: 'https://agentrouter.org',
  siteUserId: 7,
};
const config = { linuxdo_oauth: true, linuxdo_client_id: 'public-app' };
const now = new Date('2026-11-13T04:00:00Z');
const response = (data) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ success: true, data }),
});
const self = (id) => response({ id, username: 'fixture', linux_do_id: '194241' });
const reward = (found) =>
  response({
    total: found ? 1 : 0,
    items: found
      ? [
          {
            user_id: 7,
            type: 4,
            created_at: now.getTime() / 1000,
            content: '每日签到成功，增加额度 $1',
          },
        ]
      : [],
  });

test('OAuth URLs use only known providers, encode state, and cannot change the destination', () => {
  assert.equal(loginProvider({ linux_do_id: '42' }), 'linuxdo');
  assert.equal(loginProvider({ linux_do_id: '', github_id: '5' }), 'github');
  assert.equal(loginProvider({ username: 'linuxdo_123' }), '');
  assert.equal(authorizationUrl('evil', 'client', 'state'), null);
  const url = new URL(authorizationUrl('linuxdo', 'a&redirect_uri=https://evil.test', 's#x&y'));
  assert.equal(url.origin, 'https://connect.linux.do');
  assert.equal(url.searchParams.get('state'), 's#x&y');
  assert.equal(url.searchParams.has('redirect_uri'), false);
  assert.throws(() => pageRequestScript('/api/oauth/state?mode=bind', 'GET'));
  assert.throws(() => pageRequestScript('/api/oauth/state?mode=login', 'POST'));
});

function oauthFixture(pages, { stateResponse = response('generated-state'), cancelAfterState = false } = {}) {
  const calls = [],
    queue = [...pages];
  let time = 0,
    active = true;
  const connection = {
    evaluate: async (expression) => {
      if (expression.includes('const {endpoint, method')) {
        calls.push('state');
        if (cancelAfterState) active = false;
        return stateResponse;
      }
      if (expression === 'performance.timeOrigin') return 100;
      if (expression.includes('oauth_mode')) return;
      if (expression.includes('const text=')) {
        calls.push('inspect');
        return queue.shift() || pages.at(-1);
      }
      if (expression.includes('button.click()')) {
        calls.push('authorize');
        return true;
      }
      assert.fail('unexpected expression');
    },
    call: async (method, params) => {
      calls.push({ method, params });
      return {};
    },
  };
  return {
    calls,
    run: () =>
      resumeOAuth(connection, account, 'linuxdo', config, {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
        timeout: 1500,
        canContinue: () => active,
      }),
  };
}
const providerPage = {
  origin: 'https://connect.linux.do',
  path: '/oauth2/authorize',
  ready: true,
  documentTime: 200,
};
const returned = {
  origin: account.siteUrl,
  path: '/console',
  ready: true,
  documentTime: 300,
};

test('saved OAuth authorization resumes and the old console cannot count as a fresh login', async () => {
  const h = oauthFixture([{ ...returned, documentTime: 100 }, providerPage, providerPage, returned]);
  assert.equal((await h.run()).status, 'authenticated');
  assert.equal(h.calls.filter((c) => c === 'authorize').length, 1);
  assert.equal(h.calls.filter((c) => c === 'inspect').length, 4);
  assert.equal(h.calls.filter((c) => c.method === 'Page.navigate').length, 1);
});

test('an immediate OAuth redirect is recognized even when the provider document was too fast to observe', async () => {
  assert.equal((await oauthFixture([returned]).run()).status, 'authenticated');
});

test('expired login, CAPTCHA, foreign pages and rate limiting stop the automated flow', async () => {
  for (const [page, status] of [
    [{ ...providerPage, password: true }, 'login'],
    [{ ...providerPage, challenge: true }, 'challenge'],
    [{ ...providerPage, origin: 'https://linux.do', path: '/login' }, 'login'],
    [{ ...providerPage, limited: true }, 'rateLimited'],
    [{ ...providerPage, blocked: true }, 'blocked'],
  ]) {
    const h = oauthFixture([page]);
    assert.equal((await h.run()).status, status);
    assert.equal(h.calls.includes('authorize'), false);
  }
  const h = oauthFixture([], {
    stateResponse: { status: 429, body: '', retryAfter: '1800' },
  });
  const result = await h.run();
  assert.equal(result.status, 'rateLimited');
  assert.equal(result.retryAfter, '1800');
  assert.deepEqual(h.calls, ['state']);
  const cancelled = oauthFixture([], { cancelAfterState: true });
  assert.equal(await cancelled.run(), null);
  assert.deepEqual(cancelled.calls, ['state']);
});

test('consent script clicks only one positive control on the expected provider endpoint', async () => {
  let script;
  // Collect the actual browser script independently to execute its DOM guards.
  let reads = 0;
  await resumeOAuth(
    {
      call: async () => ({}),
      evaluate: async (expression) => {
        if (expression.includes('const {endpoint, method')) return response('state');
        if (expression === 'performance.timeOrigin') return 100;
        if (expression.includes('const text=')) return reads++ ? returned : providerPage;
        if (expression.includes('button.click()')) {
          script = expression;
          return true;
        }
      },
    },
    account,
    'linuxdo',
    config,
    { sleep: async () => {} },
  );
  let clicked = 0;
  const button = {
    textContent: '允许',
    disabled: false,
    getClientRects: () => [{}],
    click: () => {
      clicked++;
    },
  };
  const location = {
    origin: providerPage.origin,
    pathname: providerPage.path,
    href: providerPage.origin + providerPage.path,
  };
  const evaluate = (buttons, blocked = false, place = location) =>
    vm.runInNewContext(script, {
      URL,
      location: place,
      document: {
        querySelector: () => (blocked ? {} : null),
        querySelectorAll: () => buttons,
      },
    });
  assert.equal(evaluate([button]), true);
  assert.equal(clicked, 1);
  for (const buttons of [
    [{ ...button, textContent: '拒绝' }],
    [button, button],
    [{ ...button, disabled: true }],
    [{ ...button, form: { action: 'https://evil.test/submit' } }],
  ])
    assert.equal(evaluate(buttons), false);
  assert.equal(evaluate([button], true), false);
  assert.equal(evaluate([button], false, { ...location, pathname: '/login' }), false);
  assert.equal(clicked, 1);
});

function checkinFixture({ found = true, identity = 7, manual = null } = {}) {
  const calls = [];
  const api = {
    check: async () => ({
      self: self(7),
      loginReward: async () => reward(false),
      close: () => calls.push('api-close'),
    }),
    invalidate: () => calls.push('invalidate'),
    import: async () => {
      calls.push('import');
      return true;
    },
  };
  const chrome = {
    autoRelogin: async (a) => {
      calls.push('auto-login');
      assert.equal(a.loginProvider, 'linuxdo');
      if (manual) return { result: manual, needsRelogin: false, watch: false };
      return {
        self: self(identity),
        autoRelogin: true,
        loginReward: async () => {
          calls.push('reward');
          return reward(found);
        },
        close: () => calls.push('chrome-close'),
      };
    },
    exportSession: async () => {
      calls.push('capture');
      return { cookies: [{}], userAgent: 'fixture' };
    },
  };
  return {
    calls,
    service: new CheckinService(api, chrome, { now: () => now, sleep: async () => {} }),
  };
}

test('AgentRouter without a reward automatically logs in and confirms the official reward before closing Chrome', async () => {
  const h = checkinFixture(),
    outcome = await h.service.run(account);
  assert.equal(outcome.result.status, 'already');
  assert.equal(outcome.autoRelogin, true);
  assert.deepEqual(h.calls, ['api-close', 'invalidate', 'auto-login', 'reward', 'capture', 'import', 'chrome-close']);
});

test('a successful automatic login without a daily reward remains unfinished and does not loop', async () => {
  const h = checkinFixture({ found: false }),
    outcome = await h.service.run(account);
  assert.equal(outcome.result.status, 'unknown');
  assert.equal(outcome.autoRelogin, true);
  assert.equal(h.calls.filter((c) => c === 'auto-login').length, 1);
  assert.ok(h.calls.includes('capture'));
});

test('a different account after OAuth never claims or overwrites the saved identity', async () => {
  const h = checkinFixture({ identity: 99 }),
    outcome = await h.service.run(account);
  assert.equal(outcome.result.identityMismatch, true);
  assert.equal(outcome.result.userId, undefined);
  assert.equal(h.calls.includes('reward'), false);
  assert.equal(h.calls.includes('capture'), false);
  assert.equal(h.calls.at(-1), 'chrome-close');
});

test('manual intervention is requested only after an automatic login attempt and preserves the logout state', async () => {
  const h = checkinFixture({
      manual: { status: 'challenge', message: 'verification' },
    }),
    outcome = await h.service.run(account);
  assert.equal(outcome.result.status, 'challenge');
  assert.equal(outcome.needsRelogin, false);
  assert.equal(outcome.watch, false);
  assert.deepEqual(h.calls, ['api-close', 'invalidate', 'auto-login']);
});
