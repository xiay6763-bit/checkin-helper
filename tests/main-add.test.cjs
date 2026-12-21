const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, settle, initialTime, existingAccount } = require('./main-fixture.cjs');

test('opening Chrome creates a pending login draft but does not save a merely opened website', async () => {
  let finish;
  const openBarrier = new Promise((resolve) => {
    finish = resolve;
  });
  const h = await fixture({ openBarrier });
  const adding = h.call('add', { name: 'new fixture' });
  await settle();
  assert.equal(h.saved.accounts.length, 1);
  let view = await h.view();
  assert.equal(view.accounts.length, 1);
  assert.equal(view.busy, true);
  assert.equal(view.pendingAdd.stage, 'opening');
  assert.ok(
    h.published.some((state) => state.pendingAdd?.message.includes('等待打开')),
    'opening progress is explained',
  );
  const duplicate = await h.call('add', { name: 'duplicate' });
  assert.equal(duplicate.ok, false);
  finish();
  const result = await adding;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.pending, true);
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(h.verified.length, 0);
  assert.equal(h.checks.length, 0);
  view = await h.view();
  assert.equal(view.pendingAdd.id, result.data.id);
  assert.equal(view.pendingAdd.stage, 'login');
  await h.tickWatch();
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(h.verified.length, 0);
});

test('only official identity confirmation commits the new account and then permits automatic check-in', async () => {
  const h = await fixture();
  const result = await h.call('add', { name: 'verified fixture' });
  assert.equal(result.ok, true, result.error);
  h.model.status = { ready: true, marker: 'console-document-1' };
  await h.tickWatch();
  assert.equal(h.verified.length, 1);
  assert.equal(h.saved.accounts.length, 2);
  const added = h.saved.accounts.find((a) => a.id === result.data.id);
  assert.equal(added.browser, 'chrome');
  assert.equal(added.siteUserId, 7);
  assert.equal(added.username, 'authenticated-fixture');
  assert.equal(h.saved.accounts[0].id, existingAccount.id);
  assert.equal(h.cleaned.length, 0);
  const view = await h.view();
  assert.equal(view.pendingAdd, null);
  assert.equal(view.addOutcome.ok, true);
  assert.equal(view.addOutcome.id, added.id);
  assert.ok(h.checks.includes(added.id), 'only a committed authenticated account may check in');
  assert.ok(
    h.waits.every((ms) => ms === 3000),
    'identity and check-in respect same-site pacing',
  );
});

test('a console/localStorage candidate whose official self response is unauthenticated stays unsaved without repeated self requests', async () => {
  const h = await fixture();
  await h.call('add', { name: 'not authenticated' });
  h.model.status = { ready: true, marker: 'cached-user-1' };
  h.model.verifyResult = {
    status: 'login',
    message: 'fixture session expired',
  };
  await h.tickWatch();
  await h.tickWatch();
  await h.tickWatch();
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(h.verified.length, 1);
  assert.equal(h.checks.length, 0);
  assert.equal((await h.view()).pendingAdd.stage, 'login');
  h.model.status = { ready: true, marker: 'fresh-authorized-document' };
  h.model.verifyResult = {
    status: 'authenticated',
    userId: 7,
    username: 'real-fixture',
  };
  await h.tickWatch();
  assert.equal(h.verified.length, 2);
  assert.equal(h.saved.accounts.length, 2);
});

test('an HTML challenge cannot commit a candidate account', async () => {
  const h = await fixture();
  await h.call('add', { name: 'verification fixture' });
  h.model.status = { ready: true, marker: 'challenge-document' };
  h.model.verifyResult = {
    status: 'challenge',
    message: 'fixture webpage verification',
  };
  await h.tickWatch();
  await h.tickWatch();
  assert.equal(h.verified.length, 1);
  assert.equal(h.saved.accounts.length, 1);
  assert.ok((await h.view()).pendingAdd);
  assert.equal(h.checks.length, 0);
});

test('returning through the login page permits fresh confirmation even when the SPA document marker stays unchanged', async () => {
  const h = await fixture();
  await h.call('add', { name: 'SPA retry fixture' });
  h.model.status = { ready: true, marker: 'same-SPA-document' };
  h.model.verifyResult = { status: 'login', message: 'expired session' };
  await h.tickWatch();
  assert.equal(h.verified.length, 1);
  assert.equal(h.saved.accounts.length, 1);
  h.model.status = { ready: false, marker: '' };
  await h.tickWatch();
  h.model.status = { ready: true, marker: 'same-SPA-document' };
  h.model.verifyResult = {
    status: 'authenticated',
    userId: 7,
    username: 'confirmed',
  };
  await h.tickWatch();
  assert.equal(h.verified.length, 2);
  assert.equal(h.saved.accounts.length, 2);
});

test('an officially authenticated account already present in the list is not duplicated under a new remark', async () => {
  const h = await fixture({ accounts: [{ ...existingAccount, siteUrl: 'https://anyrouter.top', checkinMode: 'profile' }] });
  await h.call('add', { name: 'duplicate official account' });
  h.model.status = { ready: true, marker: 'console-document' };
  h.model.verifyResult = {
    status: 'authenticated',
    userId: existingAccount.siteUserId,
    username: 'existing-fixture',
  };
  await h.tickWatch();
  const view = await h.view();
  assert.equal(view.accounts.length, 1);
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(view.pendingAdd, null);
  assert.equal(view.addOutcome.ok, false);
  assert.match(view.addOutcome.message, /已存在/);
  assert.equal(h.cleaned.length, 1);
  assert.equal(h.checks.length, 0);
});

test('Chrome launch failure rolls back the draft, but transient identity failure preserves it', async () => {
  const start = await fixture({
    openError: new Error('fixture Chrome start failed'),
  });
  const failed = await start.call('add', { name: 'failed start' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /fixture Chrome start failed/);
  assert.equal(start.saved.accounts.length, 1);
  assert.equal(start.cleaned.length, 1);
  assert.notEqual(start.cleaned[0], existingAccount.id);
  assert.equal((await start.view()).pendingAdd, null);
  const h = await fixture();
  await h.call('add', { name: 'failed verification' });
  h.model.status = { ready: true, marker: 'console-document' };
  h.model.verifyResult = { status: 'network', message: 'fixture proxy failed' };
  await h.tickWatch();
  const view = await h.view();
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(view.pendingAdd.stage, 'login');
  assert.equal(view.addOutcome, null);
  assert.match(view.pendingAdd.message, /连接失败/);
  assert.equal(h.cleaned.length, 0);
});

test('identity rate limiting discards the unsaved draft and permits a later manual retry', async () => {
  const h = await fixture({ accounts: [{ ...existingAccount, siteUrl: 'https://anyrouter.top', checkinMode: 'profile' }] });
  await h.call('add', { name: 'limited draft' });
  h.model.status = { ready: true, marker: 'console-document' };
  h.model.verifyResult = {
    status: 'rateLimited',
    message: 'fixture rate limit',
    retryAfter: '1800',
  };
  await h.tickWatch();
  assert.equal(h.saved.accounts.length, 1);
  assert.ok(h.saved.siteProtection['https://anyrouter.top'].cooldownUntil >= initialTime + 1800000);
  const view = await h.view();
  assert.equal(view.coolingDown, true);
  assert.equal(view.pendingAdd, null);
  assert.equal(view.addOutcome.ok, false);
  const started = h.opened.length;
  assert.equal((await h.call('add', { name: 'another draft' })).ok, true);
  assert.equal(h.opened.length, started + 1);
  assert.equal((await h.view()).accounts[0].autoPaused, true);
});

test('a save failure after authentication rolls back the newly opened profile without changing existing accounts', async () => {
  const h = await fixture({
    saveError: new Error('fixture disk write failed'),
  });
  await h.call('add', { name: 'unsaved authenticated draft' });
  h.model.status = { ready: true, marker: 'console-document' };
  await h.tickWatch();
  const view = await h.view();
  assert.equal(h.saved.accounts.length, 1);
  assert.equal(view.accounts.length, 1);
  assert.equal(view.pendingAdd, null);
  assert.equal(view.addOutcome.ok, false);
  assert.match(view.addOutcome.message, /保存失败/);
  assert.equal(h.cleaned.length, 1);
  assert.notEqual(h.cleaned[0], existingAccount.id);
  assert.equal(h.checks.length, 0);
});

test('cancel or closing Chrome while waiting leaves the account unsaved', async () => {
  for (const closed of [false, true]) {
    const h = await fixture();
    const added = await h.call('add', { name: 'cancelled login' });
    if (closed) {
      h.model.status = null;
      await h.tickWatch();
    } else assert.equal((await h.call('cancelAdd', { id: added.data.id })).ok, true);
    const view = await h.view();
    assert.equal(view.accounts.length, 1);
    assert.equal(view.pendingAdd, null);
    assert.equal(view.addOutcome.ok, false);
    assert.equal(h.cleaned.length, 1);
    assert.equal(h.verified.length, 0);
    assert.equal(h.checks.length, 0);
  }
});

test('cancel during an in-flight identity check defeats its late authenticated response', async () => {
  let finish;
  const verifyBarrier = new Promise((resolve) => {
    finish = resolve;
  });
  const h = await fixture({ verifyBarrier });
  const added = await h.call('add', { name: 'cancelled verification' });
  h.model.status = { ready: true, marker: 'console-document' };
  await h.tickWatch();
  assert.equal(h.verified.length, 1);
  assert.equal((await h.view()).pendingAdd.stage, 'verifying');
  assert.equal((await h.call('cancelAdd', { id: added.data.id })).ok, true);
  finish();
  await h.drain();
  const view = await h.view();
  assert.equal(view.accounts.length, 1);
  assert.equal(view.pendingAdd, null);
  assert.equal(view.addOutcome.ok, false);
  assert.equal(h.checks.length, 0);
  assert.equal(h.cleaned.length, 1);
});

test('quit or cancel while Chrome is opening prevents a late successful open from committing', async () => {
  for (const quitting of [false, true]) {
    let finish;
    const openBarrier = new Promise((resolve) => {
      finish = resolve;
    });
    const h = await fixture({ openBarrier });
    const adding = h.call('add', { name: 'cancelled opening' });
    await settle();
    const id = (await h.view()).pendingAdd.id;
    if (quitting) h.appEvents.get('before-quit')();
    else assert.equal((await h.call('cancelAdd', { id })).ok, true);
    finish();
    await adding;
    await h.drain();
    assert.equal((await h.view()).accounts.length, 1);
    assert.equal(h.saved.accounts.length, 1);
    assert.equal(h.verified.length, 0);
    assert.equal(h.checks.length, 0);
    assert.equal(h.liveProfiles.size, 0, 'a cancelled late Chrome open must be cleaned after it actually opens');
  }
});
