const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  accountForToday,
  classifyResponse,
  normalizeSettings,
  dueAccounts,
  startupAccounts,
  beijingClock,
  partitionFor,
  SerialQueue,
} = require('../app/core.cjs');

const response = (json, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
test('HTTP 200 verification page is not parsed as JSON or counted as successful', () => {
  const r = classifyResponse({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: "<html><script>var arg1='...'; acw_sc__v2</script></html>",
  });
  assert.equal(r.status, 'challenge');
  assert.match(r.message, /验证/);
});
test('HTML detection works even when the content type is wrong', () => {
  assert.equal(
    classifyResponse({
      status: 200,
      contentType: 'application/json',
      body: '<html><script>challenge</script>',
    }).status,
    'challenge',
  );
});
test('login, success, already checked in, endpoint failure, and unknown stay distinct', () => {
  assert.equal(classifyResponse(response({ success: false, message: '未登录或登录已过期' })).status, 'login');
  assert.equal(classifyResponse(response({ success: true, message: '签到成功' })).status, 'success');
  assert.equal(classifyResponse(response({ success: false, message: '今天已经签到过了' })).status, 'already');
  assert.equal(
    classifyResponse(response({ success: false, message: 'Invalid URL (POST /api/user/sign_in)' }, 404)).status,
    'unsupported',
  );
  assert.equal(classifyResponse(response({ message: 'OK' })).status, 'unknown');
  assert.equal(classifyResponse(response({ success: true }, 503)).status, 'error');
  assert.equal(classifyResponse({ status: 200, body: '' }).status, 'error');
  assert.equal(classifyResponse({ error: 'net::ERR_PROXY_CONNECTION_FAILED' }).status, 'network');
});
test('stopped tasks and older saved stop notices leave the account message blank', () => {
  assert.deepEqual(classifyResponse({ error: 'AbortError', cancelled: true }), { status: 'idle', message: '' });
  const previous = { status: 'idle', message: '任务已停止。' };
  assert.equal(accountForToday(previous, '2026-11-12').message, '');
  const pending = { status: 'unknown', message: '已停止等待，请先到官网核对签到结果。' };
  assert.equal(accountForToday(pending, '2026-11-12').message, pending.message);
});
test('being logged in is not itself counted as a confirmed daily reward', () => {
  const result = classifyResponse(response({ success: true, data: { id: 7, username: 'test' } }), 'self');
  assert.equal(result.status, 'authenticated');
  assert.equal(result.userId, 7);
  assert.equal(classifyResponse(response({ success: true, data: {} }), 'self').status, 'login');
});
test('Beijing midnight and delayed start work independently of host timezone', () => {
  assert.deepEqual(beijingClock(new Date('2026-11-11T16:00:00Z')), {
    day: '2026-11-12',
    time: '00:00',
  });
  const s = { dailyEnabled: true, dailyTime: '09:00' };
  const accounts = [
    { id: 'new' },
    { id: 'done', lastSuccessDay: '2026-11-12' },
    { id: 'failed', lastDailyDay: '2026-11-12' },
  ];
  assert.deepEqual(dueAccounts(accounts, s, new Date('2026-11-12T00:59:00Z')), []);
  assert.deepEqual(dueAccounts(accounts, s, new Date('2026-11-12T03:00:00Z')), ['new']);
  assert.deepEqual(dueAccounts(accounts, { ...s, dailyEnabled: false }, new Date('2026-11-12T03:00:00Z')), []);
  assert.deepEqual(dueAccounts(accounts, s, new Date('2026-11-13T03:00:00Z')), ['new', 'done', 'failed']);
});
test('proxy validation accepts usable schemes and rejects credential/path injection', () => {
  const base = { proxyMode: 'custom', dailyTime: '09:00' };
  assert.equal(normalizeSettings({ ...base, proxyServer: '127.0.0.1:7897' }).proxyServer, 'http://127.0.0.1:7897');
  assert.equal(
    normalizeSettings({ ...base, proxyServer: 'socks5://127.0.0.1:7897' }).proxyServer,
    'socks5://127.0.0.1:7897',
  );
  for (const proxyServer of ['', 'http://user:password@host:80', 'file:///etc/passwd', 'http://host:7897/path']) {
    assert.throws(() => normalizeSettings({ ...base, proxyServer }));
  }
  assert.throws(() =>
    normalizeSettings({
      ...base,
      proxyServer: 'localhost:7897',
      dailyTime: '25:00',
    }),
  );
});
test('startup check-in defaults on for old settings and can be explicitly disabled', () => {
  const old = { proxyMode: 'system', dailyEnabled: false, dailyTime: '09:00' };
  assert.equal(normalizeSettings(old).startupEnabled, true);
  assert.equal(normalizeSettings({ ...old, startupEnabled: false }).startupEnabled, false);
});
test('opening selects unfinished accounts before the daily time and retries an earlier automatic failure', () => {
  const now = new Date('2026-11-12T00:00:00Z');
  const accounts = [
    { id: 'new' },
    { id: 'done', lastSuccessDay: '2026-11-12' },
    { id: 'failed', lastAutoDay: '2026-11-12' },
  ];
  const settings = {
    startupEnabled: true,
    dailyEnabled: true,
    dailyTime: '09:00',
  };
  assert.deepEqual(dueAccounts(accounts, settings, now), []);
  assert.deepEqual(startupAccounts(accounts, settings, now), ['new', 'failed']);
  assert.deepEqual(startupAccounts(accounts, { ...settings, dailyEnabled: false }, now), ['new', 'failed']);
  assert.deepEqual(startupAccounts(accounts, { ...settings, startupEnabled: false }, now), []);
  assert.deepEqual(startupAccounts(accounts, settings, new Date('2026-11-12T16:00:00Z')), ['new', 'done', 'failed']);
});
test('account partition ids cannot point at another profile or a filesystem path', () => {
  const a = '11111111-1111-1111-1111-111111111111',
    b = '22222222-2222-2222-2222-222222222222';
  assert.notEqual(partitionFor(a), partitionFor(b));
  assert.equal(partitionFor(a), partitionFor(a));
  assert.throws(() => partitionFor('../../metapi'));
});
test('batch requests run serially; duplicate clicks coalesce; one failure does not stop other accounts', async () => {
  const q = new SerialQueue(),
    order = [];
  let finish;
  const barrier = new Promise((resolve) => {
    finish = resolve;
  });
  const first = q.run('a', async () => {
    order.push('start a');
    await barrier;
    order.push('end a');
    throw new Error('expired');
  });
  assert.equal(
    q.run('a', () => assert.fail('duplicate ran')),
    first,
  );
  const second = q.run('b', () => {
    order.push('b');
    return 'ok';
  });
  const caught = assert.rejects(first, /expired/);
  await Promise.resolve();
  assert.deepEqual(order, ['start a']);
  finish();
  await caught;
  assert.equal(await second, 'ok');
  assert.deepEqual(order, ['start a', 'end a', 'b']);
});
