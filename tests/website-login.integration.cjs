// Real headless Chrome with an isolated profile. All page traffic is fulfilled
// locally through CDP; only synthetic fixture credentials are used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ChromeProfiles, findChrome } = require('../app/chrome.cjs');
const origin = 'https://agentrouter.org';
const credentials = {
  username: 'fixture@example.test',
  password: 'isolated-website-password',
};
for (const mode of ['password', 'retry', 'oauth', 'cancel'])
  test(
    `real Chrome website ${mode} login remembers only successful official credentials`,
    { skip: !findChrome(), timeout: 40000 },
    async () => {
      const root = path.resolve(__dirname, '..', '.qa-background-checkin', `website-${mode}-${Date.now()}`);
      const account = {
          id: '11111111-1111-1111-1111-111111111111',
          siteUrl: origin,
        },
        errors = [],
        launches = [];
      const user = {
        id: 7,
        username: 'fixture-user',
        ...(mode === 'oauth' ? { linux_do_id: 'fixture' } : {}),
      };
      let loggedIn = false;
      const profiles = new ChromeProfiles(
        root,
        () => ({ proxyMode: 'direct' }),
        findChrome(),
        (exe, args, options) => {
          launches.push({ args, options });
          return spawn(exe, [...args.slice(0, -1), '--disable-background-networking', args.at(-1)], options);
        },
      );
      let page;
      try {
        page = await profiles.page(account, true, { background: true });
        const connection = page.connection;
        connection.socket.addEventListener('message', (event) => {
          const message = JSON.parse(event.data);
          if (message.method !== 'Fetch.requestPaused') return;
          const { requestId, request } = message.params,
            url = new URL(request.url);
          void (async () => {
            let body,
              type = 'application/json',
              code = 200;
            assert.equal(url.origin, origin);
            if (url.pathname === '/login') {
              type = 'text/html';
              body = `<!doctype html><form id="login"><input id="username"><input id="password" type="password"><button>Login</button></form><script>
            document.getElementById('login').onsubmit=async event=>{event.preventDefault();window.finished=false;
              const data=await (await fetch('/api/user/login?turnstile=',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:document.getElementById('username').value,password:document.getElementById('password').value})})).json();
              if(data.success){localStorage.setItem('user',JSON.stringify(data.data));history.pushState({},'', '/console');}window.finished=true;};
            </script>`;
            } else if (url.pathname === '/api/user/login') {
              const submitted = JSON.parse(request.postData);
              loggedIn = submitted.username === credentials.username && submitted.password === credentials.password;
              body = JSON.stringify(
                loggedIn ? { success: true, data: user } : { success: false, message: 'incorrect password' },
              );
            } else if (url.pathname === '/api/oauth/linuxdo') {
              loggedIn = true;
              body = JSON.stringify({ success: true, data: user });
            } else if (url.pathname === '/api/user/self') {
              assert.equal(loggedIn, true);
              body = JSON.stringify({ success: true, data: user });
            } else {
              code = 404;
              body = '{}';
            }
            await connection.call('Fetch.fulfillRequest', {
              requestId,
              responseCode: code,
              responseHeaders: [{ name: 'Content-Type', value: type }],
              body: Buffer.from(body).toString('base64'),
            });
          })().catch((error) => {
            errors.push(error.message);
            void connection.call('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
          });
        });
        await connection.call('Fetch.enable', {
          patterns: [{ urlPattern: 'http*' }],
        });
        await profiles.startRememberingLogin(account, page);
        // Navigation replaces the blank document while the dedicated capture
        // connection stays attached, exactly as it does in the add-account flow.
        await connection.call('Page.navigate', { url: origin + '/login' });
        for (let i = 0; i < 60; i++) {
          if (await connection.evaluate("document.readyState==='complete' && !!document.getElementById('login')"))
            break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const submit = async (password) => {
          await connection.evaluate(
            `document.getElementById('username').value=${JSON.stringify(credentials.username)};document.getElementById('password').value=${JSON.stringify(password)};document.getElementById('login').requestSubmit();`,
          );
          for (let i = 0; i < 80; i++) {
            if (await connection.evaluate('window.finished===true')) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('fixture form did not finish');
        };
        if (mode === 'oauth')
          await connection.evaluate(
            `(async()=>{const data=await (await fetch('/api/oauth/linuxdo',{method:'POST'})).json();localStorage.setItem('user',JSON.stringify(data.data));history.pushState({},'', '/console');})()`,
          );
        else {
          if (mode === 'retry') await submit('wrong-fixture-password');
          if (mode === 'cancel') profiles.stopRememberingLogin(account);
          await submit(credentials.password);
        }
        const result = await profiles.verifyLogin(account);
        assert.equal(result.status, 'authenticated', JSON.stringify(result));
        assert.equal(result.userId, 7);
        const saved = await profiles.takeRememberedLogin(account, result.userId);
        assert.deepEqual(saved, ['password', 'retry'].includes(mode) ? credentials : null);
        assert.equal(profiles.loginCaptures.size, 0);
        assert.equal(await profiles.takeRememberedLogin(account, result.userId), null);
        assert.deepEqual(errors, []);
        assert.ok(launches.every(({ args, options }) => args.includes('--headless=new') && options.windowsHide));
      } finally {
        page?.connection.close();
        await profiles.remove(account);
      }
    },
  );

test('real Chrome recognizes an OAuth console in a new tab while the original login tab remains open',
  { skip: !findChrome(), timeout: 30000 }, async () => {
    const root = path.resolve(__dirname, '..', '.qa-background-checkin', `login-tabs-${Date.now()}`);
    const account = { id: '11111111-1111-1111-1111-111111111111', siteUrl: origin };
    const errors = [], requests = [];
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }));
    let original, authorized;
    const serve = async (connection) => {
      connection.socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.method !== 'Fetch.requestPaused') return;
        const { requestId, request } = message.params;
        void (async () => {
          const url = new URL(request.url);
          assert.equal(url.origin, origin);
          let body = '<!doctype html><main>Login</main>', type = 'text/html';
          if (url.pathname === '/console/personal') {
            body = '<!doctype html><main>Console</main><script>localStorage.setItem("user",JSON.stringify({id:7}));</script>';
          } else if (url.pathname === '/api/user/self') {
            requests.push({ endpoint: url.pathname, method: request.method });
            type = 'application/json';
            body = JSON.stringify({ success: true, data: { id: 7, username: 'fixture-user', github_id: 'fixture' } });
          }
          await connection.call('Fetch.fulfillRequest', {
            requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: type }],
            body: Buffer.from(body).toString('base64'),
          });
        })().catch((error) => {
          errors.push(error.message);
          void connection.call('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        });
      });
      await connection.call('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
    };
    const navigate = async (connection, pathname) => {
      await connection.call('Page.navigate', { url: origin + pathname });
      for (let i = 0; i < 80; i++) {
        if (await connection.evaluate(`location.pathname===${JSON.stringify(pathname)} && document.readyState==='complete'`)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('fixture navigation did not finish');
    };
    try {
      original = await profiles.page(account, true, { background: true });
      await serve(original.connection);
      await navigate(original.connection, '/login');
      const { targetId } = await original.connection.call('Target.createTarget', { url: 'about:blank' });
      const info = (await profiles.readEndpoint(original.runtime.port, '/json/list')).find((page) => page.id === targetId);
      authorized = await profiles.connectBrowser(info.webSocketDebuggerUrl, original.runtime.port);
      await serve(authorized);
      await navigate(authorized, '/console/personal');
      assert.equal(original.runtime.targetId, original.info.id);
      assert.equal((await profiles.loginStatus(account)).ready, true);
      assert.equal(original.runtime.targetId, targetId);
      const result = await profiles.verifyLogin(account);
      assert.equal(result.status, 'authenticated');
      assert.equal(result.userId, 7);
      assert.equal(result.loginProvider, 'github');
      assert.equal(await original.connection.evaluate('location.pathname'), '/login');
      assert.deepEqual(requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
      assert.deepEqual(errors, []);
    } finally {
      authorized?.close();
      original?.connection.close();
      await profiles.remove(account);
    }
  });
