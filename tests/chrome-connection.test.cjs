'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHiddenTarget } = require('../app/chrome-connection.cjs');

const runtime = { browserUrl: 'ws://127.0.0.1:43210/devtools/browser/test', port: 43210 };

function fixture({ onConnect = () => {}, onCall = () => undefined } = {}) {
  const calls = [],
    hiddenTargets = new Set();
  let disconnected = 0;
  const browser = {
    async call(method, params, timeout, sessionId, signal) {
      calls.push({ method, params, timeout, sessionId, signal });
      const result = await onCall(method);
      if (result !== undefined) return result;
      if (method === 'Target.createTarget') return { targetId: 'hidden-target' };
      if (method === 'Target.attachToTarget') return { sessionId: 'hidden-session' };
      return {};
    },
    async evaluate(expression, sessionId, signal) {
      calls.push({ expression, sessionId, signal });
      return 'evaluated';
    },
    close() {
      disconnected++;
    },
  };
  return {
    calls,
    hiddenTargets,
    connect: async () => {
      onConnect();
      return browser;
    },
    get disconnected() {
      return disconnected;
    },
  };
}

test('an already cancelled hidden-page request never connects to Chrome', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    createHiddenTarget(runtime, {
      signal: controller.signal,
      connect: () => assert.fail('cancelled request must not connect'),
    }),
    { code: 'OPEN_CANCELLED' },
  );
});

test('cancellation during connection, creation or attachment releases every acquired resource', async () => {
  for (const phase of ['connect', 'Target.createTarget', 'Target.attachToTarget']) {
    const controller = new AbortController();
    const h = fixture({
      onConnect: () => {
        if (phase === 'connect') controller.abort();
      },
      onCall: (method) => {
        if (method === phase) controller.abort();
      },
    });
    await assert.rejects(createHiddenTarget(runtime, { ...h, signal: controller.signal }), { code: 'OPEN_CANCELLED' });
    assert.equal(h.hiddenTargets.size, 0);
    assert.equal(h.disconnected, 1);
    assert.deepEqual(
      h.calls.map(({ method }) => method),
      phase === 'connect'
        ? []
        : [
            'Target.createTarget',
            ...(phase === 'Target.attachToTarget' ? ['Target.attachToTarget'] : []),
            'Target.closeTarget',
          ],
    );
    if (h.calls.length) assert.equal(h.calls.at(-1).signal, undefined, 'cancellation must not block cleanup');
  }
});

test('incomplete protocol responses and a failed target close still release the connection and bookkeeping', async () => {
  for (const incomplete of ['Target.createTarget', 'Target.attachToTarget']) {
    const h = fixture({
      onCall: (method) => {
        if (method === incomplete) return {};
        if (method === 'Target.closeTarget') throw new Error('already closed');
      },
    });
    await assert.rejects(createHiddenTarget(runtime, h), /未能/);
    assert.equal(h.hiddenTargets.size, 0);
    assert.equal(h.disconnected, 1);
    assert.equal(
      h.calls.filter(({ method }) => method === 'Target.closeTarget').length,
      incomplete === 'Target.createTarget' ? 0 : 1,
    );
  }
});

test('scoped commands carry cancellation and concurrent close calls await one cleanup', async () => {
  let finishClose;
  const barrier = new Promise((resolve) => {
    finishClose = resolve;
  });
  const h = fixture({ onCall: (method) => (method === 'Target.closeTarget' ? barrier : undefined) });
  const controller = new AbortController();
  const target = await createHiddenTarget(runtime, { ...h, signal: controller.signal });
  await target.connection.call('Page.navigate', { url: 'about:blank' }, 1234);
  assert.equal(await target.connection.evaluate('test'), 'evaluated');
  for (const call of h.calls.slice(-2)) {
    assert.equal(call.sessionId, 'hidden-session');
    assert.equal(call.signal, controller.signal);
  }
  controller.abort();
  const first = target.connection.close(),
    second = target.connection.close();
  assert.equal(first, second);
  assert.equal(h.disconnected, 0);
  finishClose({});
  await Promise.all([first, second]);
  assert.equal(h.disconnected, 1);
  assert.equal(h.hiddenTargets.size, 0);
  assert.equal(h.calls.filter(({ method }) => method === 'Target.closeTarget').length, 1);
  assert.equal(h.calls.at(-1).sessionId, undefined);
  assert.equal(h.calls.at(-1).signal, undefined);
});
