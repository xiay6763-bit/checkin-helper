const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebsiteLoginCapture } = require('../app/website-login-capture.cjs');
const { ChromeProfiles } = require('../app/chrome.cjs');
const origin = 'https://agentrouter.org',
  account = { siteUrl: origin };
const credentials = {
  username: 'fixture@example.test',
  password: 'fixture-secret',
};
const success = { success: true, data: { id: 7, username: 'fixture' } };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
async function fixture(options = {}) {
  const socket = new EventTarget(),
    calls = [],
    posts = new Map(),
    bodies = new Map();
  let closed = 0;
  const connection = {
    socket,
    close() {
      if (!closed++) {
        socket.dispatchEvent(new Event('close'));
      }
    },
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'Network.getRequestPostData') return { postData: await posts.get(params.requestId) };
      if (method === 'Network.getResponseBody') return { body: await bodies.get(params.requestId) };
      return {};
    },
  };
  const capture = await WebsiteLoginCapture.start(connection, account, {
    enabled: true,
    ...options,
  });
  const emit = (method, params) =>
    socket.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ method: 'Network.' + method, params }),
      }),
    );
  return {
    capture,
    calls,
    socket,
    connection,
    posts,
    bodies,
    emit,
    get closed() {
      return closed;
    },
    request(id = '1', value = credentials, url = origin + '/api/user/login?turnstile=') {
      posts.set(id, JSON.stringify(value));
      emit('requestWillBeSent', {
        requestId: id,
        request: { method: 'POST', url },
      });
    },
    response(id = '1', body = success, status = 200, url = origin + '/api/user/login') {
      bodies.set(id, typeof body === 'string' ? body : JSON.stringify(body));
      emit('responseReceived', {
        requestId: id,
        response: { status, url, mimeType: 'application/json' },
      });
      emit('loadingFinished', { requestId: id });
    },
  };
}

test('capture must be enabled for an owned AgentRouter HTTPS login window', async () => {
  for (const [siteUrl, options] of [
    [origin, {}],
    ['https://other.test', { enabled: true }],
    ['http://agentrouter.org', { enabled: true }],
  ]) {
    let closed = false;
    await assert.rejects(
      WebsiteLoginCapture.start(
        {
          close() {
            closed = true;
          },
          call() {
            assert.fail('network enabled');
          },
        },
        { siteUrl },
        options,
      ),
    );
    assert.equal(closed, true);
  }
});
test('only the exact same-origin password endpoint requests a body; provider and unrelated requests are ignored', async () => {
  const h = await fixture();
  for (const url of [
    'https://github.com/session',
    'https://linux.do/session',
    'https://connect.linux.do/api/user/login',
    origin + '/api/oauth/linuxdo',
    origin + '/api/user/login/',
    'http://agentrouter.org/api/user/login',
    'https://agentrouter.org.evil.test/api/user/login',
  ])
    h.request(url, credentials, url);
  h.emit('requestWillBeSent', {
    requestId: 'get',
    request: { method: 'GET', url: origin + '/api/user/login' },
  });
  assert.deepEqual(
    h.calls.map((c) => c.method),
    ['Network.enable'],
  );
  assert.equal(h.calls[0].params.maxPostDataSize, 0);
  assert.equal(await h.capture.take(7), null);
});
test('website password is released once only after successful login and matching independently verified identity', async () => {
  const h = await fixture();
  h.request();
  h.response();
  assert.deepEqual(await h.capture.take(7), credentials);
  assert.equal(await h.capture.take(7), null);
  assert.equal(h.closed, 1);
  assert.equal(h.capture.requests.size, 0);
  assert.equal(h.capture.confirmed, null);
});
test('failed, challenged, malformed and mismatched logins never release credentials', async () => {
  for (const [body, status, userId] of [
    [{ success: false, message: 'bad password ' + credentials.password }, 200, 7],
    [{ success: true, data: { id: 7, require_2fa: true } }, 200, 7],
    [{ success: false, message: 'turnstile verification' }, 200, 7],
    ['<html>captcha</html>', 403, 7],
    [success, 429, 7],
    [success, 200, 8],
    [{ success: true }, 200, 7],
    ['not json', 200, 7],
  ]) {
    const h = await fixture();
    h.request();
    h.response('1', body, status);
    assert.equal(await h.capture.take(userId), null);
  }
});
test('a retry discards the earlier attempt even if its response arrives last', async () => {
  const h = await fixture();
  h.request('wrong', { ...credentials, password: 'wrong' });
  h.response('wrong', { success: false });
  await settle();
  h.request('old', { ...credentials, password: 'old' });
  const delayed = deferred();
  h.bodies.set('old', delayed.promise);
  h.emit('responseReceived', {
    requestId: 'old',
    response: {
      status: 200,
      url: origin + '/api/user/login',
      mimeType: 'application/json',
    },
  });
  h.emit('loadingFinished', { requestId: 'old' });
  // Start a newer request before the older response can commit its credentials.
  h.request('correct');
  h.response('correct');
  delayed.resolve(JSON.stringify(success));
  assert.deepEqual(await h.capture.take(7), credentials);
});
test('redirects, failed requests, cancellation and browser closure clear pending credentials', async () => {
  for (const mode of ['redirect', 'failed', 'cancel', 'close']) {
    const h = await fixture();
    h.request();
    if (mode === 'redirect')
      h.emit('requestWillBeSent', {
        requestId: '1',
        redirectResponse: { status: 302 },
        request: { method: 'GET', url: origin + '/console' },
      });
    if (mode === 'failed') h.emit('loadingFailed', { requestId: '1' });
    if (mode === 'cancel') h.capture.stop();
    if (mode === 'close') h.connection.close();
    h.response();
    assert.equal(await h.capture.take(7), null);
    assert.equal(h.capture.requests.size, 0);
  }
});
test('taking waits for loadingFinished and pending body reads, while cancellation defeats a late response', async () => {
  for (const cancel of [false, true]) {
    const h = await fixture();
    h.request();
    const taking = h.capture.take(7);
    await settle();
    if (cancel) h.capture.stop();
    h.response();
    assert.deepEqual(await taking, cancel ? null : credentials);
  }
});
test('unrelated redirects do not erase a successful password, and stale confirmations expire', async () => {
  let now = 1000;
  const h = await fixture({ now: () => now });
  h.request();
  h.response();
  await settle();
  h.emit('requestWillBeSent', {
    requestId: 'asset',
    redirectResponse: { status: 302 },
    request: { method: 'GET', url: origin + '/asset' },
  });
  assert.deepEqual(await h.capture.take(7), credentials);
  const expired = await fixture({ now: () => now });
  expired.request();
  expired.response();
  await settle();
  now += 120001;
  assert.equal(await expired.capture.take(7), null);
});
test('account cancellation closes an in-flight capture read through ChromeProfiles', async () => {
  const h = await fixture();
  h.request();
  const profiles = Object.create(ChromeProfiles.prototype),
    draft = { id: 'fixture-draft' };
  profiles.loginCaptures = new Map([[draft.id, h.capture]]);
  const taking = profiles.takeRememberedLogin(draft, 7);
  profiles.stopRememberingLogin(draft);
  assert.equal(await taking, null);
  assert.equal(h.closed, 1);
  assert.equal(profiles.loginCaptures.size, 0);
});
