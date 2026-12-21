// Real Chrome, isolated disposable profile, all HTTP(S) requests fulfilled from
// local fixtures through CDP. No production accounts, servers or credentials.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ChromeProfiles, CdpConnection, findChrome } = require('../app/chrome.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const origin = 'https://agentrouter.org';
const response = (data) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ success: true, data }),
});

for (const mode of ['oauth', 'password', 'password-rejected', 'password-captcha', 'password-no-reward', 'password-self-challenge'])
  test(
    `real hidden Chrome ${mode} login verifies rewards, preserves identity and closes its background window`,
    { skip: !findChrome(), timeout: 45000 },
    async () => {
      const root = path.resolve(__dirname, '..', '.qa-background-checkin', `${mode}-${Date.now()}`);
      const account = {
        id: '11111111-1111-1111-1111-111111111111',
        siteUrl: origin,
        siteUserId: 7,
        username: 'linuxdo_194241',
      };
      const credentials = {
        username: account.username,
        password: 'isolated-fixture-password',
      };
      const launches = [],
        requests = [],
        interceptErrors = [];
      let loggedIn = true,
        rewarded = false,
        imported = false;
      const user = {
        id: 7,
        username: account.username,
        ...(mode === 'oauth' ? { linux_do_id: '123' } : {}),
      };
      const reward = () => ({
        total: rewarded ? 1 : 0,
        items: rewarded
          ? [
              {
                user_id: 7,
                type: 4,
                created_at: Date.now() / 1000,
                content: '每日签到成功，增加额度 $1',
              },
            ]
          : [],
      });
      const connect = async (url, port) => {
        const connection = await CdpConnection.connect(url, port),
          call = connection.call.bind(connection);
        connection.socket.addEventListener('message', (event) => {
          const message = JSON.parse(event.data);
          if (message.method !== 'Fetch.requestPaused') return;
          const { requestId, request } = message.params,
            uri = new URL(request.url);
          requests.push({
            origin: uri.origin,
            path: uri.pathname,
            method: request.method,
          });
          let type = 'application/json',
            body,
            status = 200;
          if (uri.origin === origin) {
            if (uri.pathname === '/api/status')
              body = JSON.stringify({
                success: true,
                data: {
                  linuxdo_oauth: true,
                  linuxdo_client_id: 'fixture-client',
                  turnstile_check: mode === 'password-captcha',
                },
              });
            else if (uri.pathname === '/api/user/self') {
              body = loggedIn ? JSON.stringify({ success: true, data: user }) : '{}';
              status = loggedIn ? 200 : 401;
              if (mode === 'password-self-challenge' && rewarded) {
                type = 'text/html';
                body = '<html><script>var appkey="CF_APP_WAF";</script></html>';
              }
            } else if (uri.pathname === '/api/user/logout') {
              loggedIn = false;
              body = '{"success":true}';
            } else if (uri.pathname === '/api/user/login') {
              assert.equal(request.method, 'POST');
              assert.deepEqual(JSON.parse(request.postData), credentials);
              if (mode === 'password-rejected')
                body = JSON.stringify({
                  success: false,
                  message: '用户名或密码错误：' + credentials.password,
                });
              else {
                loggedIn = true;
                rewarded = mode !== 'password-no-reward';
                body = JSON.stringify({
                  success: true,
                  data: { ...user, checked_in: true },
                });
              }
            } else if (uri.pathname === '/api/oauth/state') {
              assert.equal(uri.searchParams.get('mode'), 'login');
              body = '{"success":true,"data":"fixture-state"}';
            } else if (uri.pathname === '/api/oauth/linuxdo') {
              loggedIn = true;
              rewarded = true;
              body = '{"success":true}';
            } else if (uri.pathname === '/api/log/self') body = JSON.stringify({ success: true, data: reward() });
            else if (uri.pathname === '/oauth/linuxdo') {
              type = 'text/html';
              body = `<!doctype html><main>Finishing login</main><script>fetch('/api/oauth/linuxdo?code=fixture&state=fixture-state').then(()=>{localStorage.setItem('user',${JSON.stringify(JSON.stringify(user))});location.href='/console';});</script>`;
            } else {
              type = 'text/html';
              body = '<!doctype html><main>Fixture console<button>Account</button></main>';
            }
          } else if (uri.origin === 'https://connect.linux.do' && uri.pathname === '/oauth2/authorize') {
            assert.equal(uri.searchParams.get('client_id'), 'fixture-client');
            assert.equal(uri.searchParams.get('state'), 'fixture-state');
            type = 'text/html';
            body = `<!doctype html><meta charset="utf-8"><button onclick="location.href='${origin}/oauth/linuxdo?code=fixture&state=fixture-state'">允许</button>`;
          } else {
            status = 400;
            body = 'unexpected fixture URL';
            interceptErrors.push(request.url);
          }
          void call(
            'Fetch.fulfillRequest',
            {
              requestId,
              responseCode: status,
              responseHeaders: [{ name: 'Content-Type', value: type + '; charset=utf-8' }],
              body: Buffer.from(body).toString('base64'),
            },
            10000,
            message.sessionId,
          ).catch((error) => interceptErrors.push(error.message));
        });
        connection.call = async (method, params, wait, sessionId) => {
          const result = await call(method, params, wait, sessionId);
          if (method === 'Target.attachToTarget')
            await call('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] }, 10000, result.sessionId);
          return result;
        };
        return connection;
      };
      const profiles = new ChromeProfiles(
        root,
        () => ({ proxyMode: 'direct' }),
        findChrome(),
        (exe, args, options) => {
          launches.push({ args, options });
          return spawn(exe, [...args.slice(0, -1), '--disable-background-networking', args.at(-1)], options);
        },
        connect,
      );
      const api = {
        check: async () => ({
          self: response(user),
          loginReward: async () => response(reward()),
          close() {},
        }),
        invalidate() {},
        import: async () => {
          assert.ok(await profiles.current(account.id));
          imported = true;
          return true;
        },
      };
      // Test the real flow and lifecycle without placing artificial cookies in the
      // browser. Production export is covered by background-checkin.integration.
      profiles.exportSession = async () => {
        assert.ok(await profiles.current(account.id));
        return { cookies: [{}], userAgent: 'fixture' };
      };
      try {
        const result = await new CheckinService(api, profiles, {
          getCredentials: () => (mode === 'oauth' ? null : credentials),
        }).run(account);
        const expected =
          {
            'password-rejected': 'login',
            'password-captcha': 'challenge',
            'password-no-reward': 'unknown',
          }[mode] || 'already';
        assert.equal(result.result.status, expected, JSON.stringify(result));
        if (['already', 'unknown'].includes(expected)) {
          assert.equal(result.autoRelogin, true);
          assert.equal(result.result.userId, 7);
          assert.equal(imported, true);
        } else assert.equal(imported, false);
        assert.ok(!JSON.stringify(result).includes(credentials.password));
        assert.equal(await profiles.current(account.id), null);
        assert.equal(profiles.hiddenTargets.size, 0);
        assert.equal(
          requests.filter((r) => r.path === '/api/user/logout').length,
          ['password-captcha'].includes(mode) ? 0 : 1,
        );
        assert.equal(requests.filter((r) => r.path === '/api/oauth/linuxdo').length, mode === 'oauth' ? 1 : 0);
        assert.equal(
          requests.filter((r) => r.path === '/api/user/login').length,
          ['password', 'password-rejected', 'password-no-reward', 'password-self-challenge'].includes(mode) ? 1 : 0,
        );
        assert.equal(
          requests.filter((r) => r.path === '/api/log/self').length,
          mode === 'password-no-reward' ? 3 : expected === 'already' ? 1 : 0,
        );
        if (mode !== 'oauth') assert.ok(requests.every((r) => r.origin === origin));
        assert.deepEqual(interceptErrors, []);
        assert.ok(
          launches.every(
            ({ args, options }) =>
              args.includes('--headless=new') && !args.includes('--new-window') && options.windowsHide,
          ),
        );
      } finally {
        await profiles.remove(account);
      }
    },
  );
