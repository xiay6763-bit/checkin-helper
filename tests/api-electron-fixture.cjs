// Runs only from api.integration.cjs in an isolated test data directory.
const { app, session, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { classifyLoginReward } = require('../app/login-reward.cjs');
const { LoginCredentials } = require('../app/login-credentials.cjs');
const root = process.argv.find((value) => value.startsWith('--qa-root='))?.slice(10);
const phase = process.argv.find((value) => value.startsWith('--qa-phase='))?.slice(11);
if (!root || !/^\d+$/.test(phase)) throw new Error('QA arguments required');
app.setPath('userData', path.join(root, 'electron-data'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
const a = { id: '11111111-1111-1111-1111-111111111111', siteUserId: 7 };
const b = { id: '22222222-2222-2222-2222-222222222222', siteUserId: 8 };
app
  .whenReady()
  .then(async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const id = req.headers.cookie?.includes('sid=A') ? 7 : req.headers.cookie?.includes('sid=B') ? 8 : 0;
      requests.push({
        path: req.url,
        id,
        userHeader: req.headers['new-api-user'],
        agent: req.headers['user-agent'],
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/log/self?')) {
        assert.equal(req.method, 'GET');
        res.end(
          JSON.stringify({
            success: !!id,
            data: {
              total: 1,
              items: [
                {
                  user_id: id,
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
      res.end(
        JSON.stringify(
          req.url === '/api/user/self'
            ? { success: !!id, data: { id } }
            : { success: !!id, message: id ? '签到成功' : '未登录' },
        ),
      );
    });
    const portFile = path.join(root, 'fixture-port.json');
    const requestedPort = phase === '1' ? 0 : JSON.parse(fs.readFileSync(portFile, 'utf8'));
    await new Promise((resolve) => server.listen(requestedPort, '127.0.0.1', resolve));
    try {
      const passwordAccount = {
        ...a,
        siteUrl: 'https://agentrouter.org',
        username: 'credential-fixture',
      };
      const credentials = new LoginCredentials(root, safeStorage),
        password = 'isolated-credential-secret';
      if (phase === '1')
        credentials.save(passwordAccount, {
          username: passwordAccount.username,
          password,
        });
      assert.equal(
        credentials.read(passwordAccount).password,
        password,
        'encrypted login password was lost after restart',
      );
      assert.ok(
        !fs.readFileSync(credentials.file(passwordAccount), 'utf8').includes(password),
        'password was saved in plaintext',
      );
      const origin = `http://127.0.0.1:${server.address().port}`;
      if (phase === '1') fs.writeFileSync(portFile, JSON.stringify(server.address().port));
      a.siteUrl = origin;
      b.siteUrl = origin;
      const { ApiSessions } = require('../app/api-session.cjs');
      const api = new ApiSessions(
        root,
        () => ({ proxyMode: 'direct' }),
        (name) => session.fromPartition(name),
        safeStorage,
      );
      if (phase === '1')
        for (const [account, value] of [
          [a, 'A'],
          [b, 'B'],
        ])
          await api.import(account, {
            userAgent: 'Checkin-QA',
            cookies: [
              {
                name: 'sid',
                value,
                domain: '127.0.0.1',
                path: '/',
                secure: false,
                httpOnly: true,
                session: true,
              },
            ],
          });
      for (const account of [a, b]) {
        const check = await api.check(account);
        assert.ok(check, 'no imported session');
        assert.equal(check.identityCached, phase === '2', 'verified identity reuse after restart');
        assert.equal(JSON.parse(check.self.body).data.id, account.siteUserId, 'cookie session was lost or mixed');
        assert.equal(JSON.parse((await check.submit(account.siteUserId)).body).success, true);
        assert.equal(
          classifyLoginReward(await check.loginReward(account.siteUserId), account.siteUserId).status,
          'already',
        );
      }
      assert.equal(requests.length, phase === '1' ? 6 : 4);
      assert.ok(requests.every((request) => request.agent === 'Checkin-QA'));
      assert.ok(
        requests.every((request) => String(request.id) === request.userHeader),
        'account cookies and user headers must stay paired',
      );
      for (const entry of api.sessions.values()) await entry.session.cookies.flushStore();
      fs.writeFileSync(path.join(root, `phase-${phase}.json`), JSON.stringify({ ok: true, requests }));
    } catch (error) {
      fs.writeFileSync(path.join(root, `phase-${phase}.json`), JSON.stringify({ ok: false, error: error.message }));
      process.exitCode = 1;
    } finally {
      server.close();
      app.quit();
    }
  })
  .catch((error) => {
    fs.writeFileSync(path.join(root, `phase-${phase}.json`), JSON.stringify({ ok: false, error: error.message }));
    app.exit(1);
  });
