const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChromeProfiles, chromeArguments } = require('../app/chrome.cjs');
const account = { id: '11111111-1111-1111-1111-111111111111' };

function fixture({ background = false, attachError = false } = {}) {
  const commands = [],
    events = [];
  const runtime = {
    background,
    port: 43210,
    browserUrl: 'ws://127.0.0.1:43210/devtools/browser/fixture',
    targetId: 'visible-account',
  };
  const browser = {
    call: async (method, params, _timeout, sessionId) => {
      commands.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'hidden-checkin' };
      if (method === 'Target.attachToTarget') {
        if (attachError) throw new Error('attach failed');
        return { sessionId: 'checkin-session' };
      }
      return {};
    },
    evaluate: async (expression, sessionId) => {
      commands.push({ expression, sessionId });
      return 'fixture';
    },
    close() {
      events.push('disconnect');
    },
  };
  const profiles = new ChromeProfiles(
    'unused',
    () => ({ proxyMode: 'direct' }),
    'unused',
    () => assert.fail('visible launch'),
    async () => browser,
  );
  profiles.ensure = async (_account, options) => {
    assert.equal(options.background, true);
    return runtime;
  };
  profiles.closeBackground = async () => {
    events.push('close-background');
  };
  profiles.page = () => assert.fail('foreground page must never be used for check-in');
  return { profiles, commands, events, runtime };
}

test('background launches have no window arguments and open only an inert blank document', () => {
  const args = chromeArguments('profile', 43210, { proxyMode: 'direct' }, 'https://example.com', true);
  assert.ok(args.includes('--headless=new'));
  assert.equal(args.at(-1), 'about:blank');
  assert.equal(args.includes('--new-window'), false);
  assert.equal(args.includes('--start-maximized'), false);
});

test('check-in uses a hidden attached target and preserves an existing foreground window', async () => {
  const h = fixture(),
    page = await h.profiles.hiddenPage(account);
  assert.deepEqual(h.commands[0].params, {
    url: 'about:blank',
    background: true,
    hidden: true,
  });
  assert.equal(h.profiles.hiddenTargets.has('hidden-checkin'), true);
  await page.connection.call('Page.navigate', { url: 'https://example.com' });
  await page.connection.evaluate('fixture');
  assert.equal(h.commands[2].sessionId, 'checkin-session');
  assert.equal(h.commands[3].sessionId, 'checkin-session');
  assert.equal(h.runtime.targetId, 'visible-account');
  await page.connection.close();
  await page.connection.close();
  assert.deepEqual(h.events, ['disconnect']);
  assert.equal(h.profiles.hiddenTargets.size, 0);
  assert.equal(h.commands.at(-1).method, 'Target.closeTarget');
});

test('a temporary headless runtime exits after check-in or a hidden-target attach failure', async () => {
  for (const attachError of [false, true]) {
    const h = fixture({ background: true, attachError });
    if (attachError) await assert.rejects(h.profiles.hiddenPage(account), /attach failed/);
    else {
      const page = await h.profiles.hiddenPage(account);
      await page.connection.close();
    }
    assert.deepEqual(h.events, ['disconnect', 'close-background']);
    assert.equal(h.profiles.hiddenTargets.size, 0);
    assert.equal(h.commands.at(-1).method, 'Target.closeTarget');
  }
});
