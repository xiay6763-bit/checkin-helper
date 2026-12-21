const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(
  add,
  cancel = async () => ({ ok: true, data: true }),
  edit = async () => ({ ok: true, data: { saved: true } }),
) {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const elements = new Map(),
    calls = [],
    created = [];
  let onState;
  const node = (tag) => {
    const classes = new Set();
    return {
      tagName: tag,
      value: '',
      textContent: '',
      disabled: false,
      open: false,
      children: [],
      listeners: new Map(),
      closeCount: 0,
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle(name, force) {
          const enabled = force === undefined ? !classes.has(name) : force;
          enabled ? classes.add(name) : classes.delete(name);
          return enabled;
        },
      },
      addEventListener(name, fn) {
        this.listeners.set(name, fn);
      },
      setAttribute() {},
      insertBefore(child, before) {
        const old = this.children.indexOf(child);
        if (old >= 0) this.children.splice(old, 1);
        const index = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(index, 0, child);
      },
      removeChild(child) {
        this.children.splice(this.children.indexOf(child), 1);
      },
      append(...children) {
        this.children.push(...children);
      },
      replaceChildren(...children) {
        this.children = children;
      },
      get lastChild() {
        return this.children.at(-1);
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.closeCount++;
      },
      focus() {},
    };
  };
  const get = (id) => {
    assert.ok(ids.has(id), `renderer referenced absent element ${id}`);
    if (!elements.has(id)) elements.set(id, node('element'));
    return elements.get(id);
  };
  const context = {
    document: {
      getElementById: get,
      querySelectorAll: () => [],
      createElement: (tag) => {
        created.push(tag);
        return node(tag);
      },
    },
    console,
    URL,
    window: {
      helper: {
        onState(fn) {
          onState = fn;
        },
        call: async (action, value) => {
          if (action === 'state') return new Promise(() => {});
          calls.push({ action, value });
          if (action === 'cancelAdd') return cancel(value);
          if (action === 'rename') return { ok: true, data: true };
          if (action === 'edit') return edit(value);
          return add(value);
        },
      },
    },
    setTimeout: () => 1,
    clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), context);
  const base = {
    today: '2026-11-11',
    accounts: [],
    labels: {},
    logs: [],
    busy: false,
    coolingDown: false,
    chromeAvailable: true,
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: false,
      dailyTime: '09:00',
      startupEnabled: true,
    },
    pendingAdd: null,
    addOutcome: null,
  };
  const emit = (partial) => onState({ ...base, ...partial });
  emit({});
  get('addAccount').onclick();
  get('accountName').value = 'keep this remark';
  return {
    get,
    calls,
    created,
    html,
    emit,
    context,
    submit: () => get('accountForm').onsubmit({ preventDefault() {} }),
  };
}

test('clicking a balance refreshes its row, then recomputes the total without a second request', async () => {
  const h = fixture(async () => ({ ok: true, data: { updated: 1, total: 1 } }));
  const accounts = [
    { id: 'a', name: 'First', balance: 100.25 },
    { id: 'b', name: 'Second', balance: 0, balanceUpdatedAt: '2026-11-11T08:00:00Z' },
  ];
  h.emit({ accounts });
  const amounts = h.get('accountList').children.map((row) => row.children[1].children[1].children[1]);
  assert.equal(amounts[1].tagName, 'button');
  await amounts[1].listeners.get('click')();
  assert.equal(h.calls[0].action, 'refreshBalance');
  assert.equal(h.calls[0].value.id, 'b');
  h.emit({ accounts, busy: true, refreshingBalances: { accountId: 'b', done: 0, total: 1 } });
  assert.equal(amounts[0].textContent, '$100.25');
  assert.equal(amounts[1].textContent, '$0.00');
  assert.equal(h.get('toast').textContent, '');
  assert.equal(h.get('totalBalanceValue').textContent, '$100.25');
  h.emit({ accounts: [accounts[0], { ...accounts[1], balance: 1.75 }] });
  assert.equal(amounts[1].textContent, '$1.75');
  assert.equal(h.get('totalBalanceValue').textContent, '$102.00');
  assert.equal(h.calls.length, 1);
  await h.get('totalBalance').onclick();
  assert.equal(h.calls[1].action, 'refreshBalances');
  assert.equal(h.get('toast').textContent, '');
  assert.ok(!h.get('totalBalance').title);
  assert.ok(!amounts[1].title);
});

test('browser errors have their own log label while completed buttons and real check-in errors remain accurate', () => {
  const h = fixture();
  const account = { id: 'fixture', name: '已签到账号', status: 'already', lastSuccessDay: '2026-11-11' };
  const log = { accountId: account.id, name: account.name, at: '2026-11-11T08:00:00Z' };
  h.emit({
    accounts: [account],
    labels: { success: '今日已签到', error: '签到未完成' },
    logs: [
      { ...log, status: 'error', operation: 'checkin', message: '网站服务暂时异常。' },
      { ...log, status: 'success', operation: 'checkin', message: '今日签到已确认。' },
      { ...log, status: 'error', operation: 'open', message: 'Chrome 页面响应超时。' },
    ],
  });
  assert.deepEqual(
    h.get('logsList').children.map((row) => row.lastChild.textContent),
    ['浏览器打开失败', '今日已签到', '签到未完成'],
  );
  assert.equal(h.get('completed').textContent, 1);
  assert.equal(h.get('attention').textContent, 0);
  const checkin = h.get('accountList').children[0].lastChild.children[1];
  assert.equal(checkin.textContent, '✓');
  assert.equal(checkin.title, '今日已签到');
  assert.equal(checkin.disabled, true);
});

test('opening failure retains the remark and dialog and restores retry without a success message', async () => {
  const h = fixture(async () => ({
    ok: false,
    error: '官网未打开，本次未添加账号。',
  }));
  await h.submit();
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('accountName').value, 'keep this remark');
  assert.match(h.get('accountError').textContent, /未添加/);
  assert.equal(h.get('submitAccount').disabled, false);
  assert.equal(h.get('submitAccount').textContent, '打开 Chrome 登录');
  assert.ok(!h.get('toast').textContent.includes('账号已添加'));
  assert.deepEqual(Object.keys(h.calls[0].value), ['name', 'siteUrl', 'checkinMode']);
});

test('editing updates only the remark without password inputs for any site', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = fixture(
      async () => assert.fail('unexpected add'),
      undefined,
      async () => barrier,
    ),
    account = {
      id: 'a',
      name: '账号',
      username: 'fixture',
      siteUrl: 'https://agentrouter.org',
      passwordLoginEnabled: true,
    };
  vm.runInNewContext('openDialog(' + JSON.stringify(account) + ')', h.context);
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('siteFields').classList.contains('hidden'), true);
  assert.equal(h.html.includes('loginSaveHint'), false);
  assert.equal(h.html.includes('credentialFields'), false);
  assert.equal(h.html.includes('loginUsername'), false);
  assert.equal(h.html.includes('loginPassword'), false);
  assert.equal(h.html.includes('clearPassword'), false);
  assert.equal(h.html.includes('removeSavedPassword'), false);
  h.get('accountName').value = '新备注';
  const saved = h.submit();
  assert.equal(h.get('submitAccount').disabled, true);
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.calls[0].action, 'edit');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0].value)), { id: 'a', name: '新备注' });
  release({ ok: true, data: { saved: true } });
  await saved;
  assert.equal(h.get('accountDialog').open, false);
  assert.equal(h.get('toast').textContent, '备注已保存');
});

test('edit save failures keep the dialog open and surface the error cleanly', async () => {
  const h = fixture(
    async () => assert.fail('unexpected add'),
    undefined,
    async () => ({ ok: false, error: '请等此账号任务完成后再编辑。' }),
  );
  vm.runInNewContext(
    'openDialog({id:"a",name:"账号",username:"fixture",siteUrl:"https://agentrouter.org"})',
    h.context,
  );
  await h.submit();
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('submitAccount').disabled, false);
  assert.match(h.get('accountError').textContent, /任务完成/);
  await h.get('cancelDialog').onclick();
  assert.equal(h.get('accountDialog').open, false);
});

test('adding opens the website without duplicate credentials fields or a save-password toggle', async () => {
  let finish;
  const barrier = new Promise((resolve) => {
    finish = resolve;
  });
  const h = fixture(async () => barrier);
  h.get('accountSitePreset').value = 'https://agentrouter.org';
  h.get('accountSitePreset').onchange();
  assert.equal(h.html.includes('loginSaveHint'), false);
  assert.equal(h.get('submitAccount').textContent, '打开 Chrome 登录');
  const adding = h.submit();
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.calls[0].action, 'add');
  assert.deepEqual(Object.keys(h.calls[0].value), ['name', 'siteUrl', 'checkinMode']);
  finish({ ok: true, data: { id: 'new-account', pending: true } });
  await adding;
  assert.equal(h.get('accountDialog').open, true);
  h.emit({
    addOutcome: {
      id: 'new-account',
      ok: true,
      message: '账号已添加，登录密码已加密保存。',
    },
  });
  assert.equal(h.get('accountDialog').open, false);
  assert.match(h.get('toast').textContent, /密码已加密保存/);
  assert.equal(h.html.includes('passwordDialog'), false);
  assert.equal(h.html.includes('passwordForm'), false);
});

test('switching to empty custom site shows checkinMode without inheriting AnyRouter profile mode', async () => {
  const h = fixture(async () => ({ ok: true, data: { saved: true } }));
  h.get('accountSitePreset').value = 'https://anyrouter.top';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('accountCheckinMode').value, 'profile');
  assert.equal(h.get('checkinModeField').classList.contains('hidden'), true);
  h.get('accountSitePreset').value = 'custom';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('accountSite').value, '');
  assert.equal(h.get('accountCheckinMode').value, 'api');
  assert.equal(h.get('checkinModeField').classList.contains('hidden'), false);
  // Custom sites can explicitly choose profile mode and keep it selected.
  h.get('accountCheckinMode').value = 'profile';
  h.get('accountCheckinMode').onchange();
  assert.equal(h.get('accountCheckinMode').value, 'profile');
  assert.equal(h.get('checkinModeField').classList.contains('hidden'), false);
  vm.runInNewContext(
    'openDialog({id:"a",name:"account",siteUrl:"https://agentrouter.org",username:"fixture",passwordLoginEnabled:true})',
    h.context,
  );
  await h.submit();
  assert.deepEqual(Object.keys(h.calls[0].value), ['id', 'name']);
  assert.equal(h.calls[0].value.credentials, undefined);
});

test('an opened Chrome page stays pending until an explicit matching login confirmation arrives', async () => {
  const h = fixture(async () => ({
    ok: true,
    data: { id: 'draft-a', pending: true },
  }));
  await h.submit();
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('submitAccount').disabled, true);
  assert.equal(h.get('cancelDialog').disabled, false);
  assert.equal(h.get('accountName').disabled, true);
  assert.equal(h.get('accountSitePreset').disabled, true);
  assert.match(h.get('accountProgress').textContent, /完成登录/);
  assert.ok(!h.get('toast').textContent.includes('账号已添加'));
  h.emit({
    busy: true,
    pendingAdd: { id: 'draft-a', name: 'keep this remark', stage: 'verifying' },
  });
  assert.equal(h.get('submitAccount').textContent, '正在确认登录…');
  h.emit({ addOutcome: { id: 'unrelated', ok: true } });
  assert.equal(h.get('accountDialog').open, true);
  h.emit({ addOutcome: { id: 'draft-a', ok: true } });
  assert.equal(h.get('accountDialog').open, false);
  assert.match(h.get('toast').textContent, /账号已添加/);
  h.emit({ addOutcome: { id: 'draft-a', ok: true } });
  assert.equal(h.get('accountDialog').closeCount, 1);
});

test('opening progress prevents duplicate submissions and keeps waiting after the pending reply', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const h = fixture(() => pending);
  const first = h.submit();
  assert.equal(h.get('submitAccount').textContent, '正在打开 Chrome…');
  assert.equal(h.get('submitAccount').disabled, true);
  assert.equal(h.get('accountName').disabled, true);
  await h.submit();
  assert.equal(h.calls.length, 1);
  assert.equal(h.get('accountDialog').open, true);
  finish({ ok: true, data: { id: 'draft-a', pending: true } });
  await first;
  assert.equal(h.get('accountDialog').open, true);
  assert.match(h.get('submitAccount').textContent, /等待官网登录/);
  assert.equal(h.get('cancelDialog').disabled, false);
});

test('confirmation before the add reply is handled once and cannot reopen the dialog', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const h = fixture(() => pending);
  const first = h.submit();
  h.emit({
    busy: true,
    pendingAdd: { id: 'draft-a', name: 'keep this remark', stage: 'opening' },
  });
  h.emit({ addOutcome: { id: 'draft-a', ok: true } });
  assert.equal(h.get('accountDialog').open, false);
  finish({ ok: true, data: { id: 'draft-a', pending: true } });
  await first;
  assert.equal(h.get('accountDialog').open, false);
  assert.equal(h.get('accountDialog').closeCount, 1);
});

test('confirmation received before either the draft event or add reply is applied after the id is known', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const h = fixture(() => pending);
  const first = h.submit();
  h.emit({ addOutcome: { id: 'draft-a', ok: true } });
  assert.equal(h.get('accountDialog').open, true);
  finish({ ok: true, data: { id: 'draft-a', pending: true } });
  await first;
  assert.equal(h.get('accountDialog').open, false);
  assert.match(h.get('toast').textContent, /账号已添加/);
});

test('login failure restores the retained remark for retry and stale outcomes cannot complete a later draft', async () => {
  let attempt = 0;
  const h = fixture(async () => ({
    ok: true,
    data: { id: `draft-${++attempt}`, pending: true },
  }));
  await h.submit();
  h.emit({
    addOutcome: {
      id: 'draft-1',
      ok: false,
      message: '登录未确认，本次未添加账号。',
    },
  });
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('accountName').value, 'keep this remark');
  assert.equal(h.get('submitAccount').disabled, false);
  assert.match(h.get('accountError').textContent, /登录未确认/);
  await h.submit();
  h.emit({ addOutcome: { id: 'draft-1', ok: true } });
  assert.equal(h.get('accountDialog').open, true);
  h.emit({ addOutcome: { id: 'draft-2', ok: true } });
  assert.equal(h.get('accountDialog').open, false);
});

test('a late rejection from a failed attempt cannot reset a newer pending login', async () => {
  let rejectFirst,
    attempt = 0;
  const firstReply = new Promise((_resolve, reject) => {
    rejectFirst = reject;
  });
  const h = fixture(() =>
    ++attempt === 1 ? firstReply : Promise.resolve({ ok: true, data: { id: 'draft-2', pending: true } }),
  );
  const first = h.submit();
  h.emit({
    busy: true,
    pendingAdd: { id: 'draft-1', name: 'keep this remark', stage: 'opening' },
  });
  h.emit({
    addOutcome: { id: 'draft-1', ok: false, message: 'First attempt failed' },
  });
  await h.submit();
  rejectFirst(new Error('Late first attempt failure'));
  await first;
  assert.equal(h.get('accountDialog').open, true);
  assert.equal(h.get('submitAccount').disabled, true);
  h.emit({ addOutcome: { id: 'draft-2', ok: true } });
  assert.equal(h.get('accountDialog').open, false);
});

test('cancel and Escape stop waiting through cancelAdd and never present a login-success message', async () => {
  for (const escape of [false, true]) {
    const h = fixture(async () => ({
      ok: true,
      data: { id: 'draft-a', pending: true },
    }));
    await h.submit();
    if (escape) {
      let prevented = false;
      h.get('accountDialog').listeners.get('cancel')({
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      await new Promise((resolve) => setImmediate(resolve));
    } else await h.get('cancelDialog').onclick();
    assert.equal(h.calls.at(-1).action, 'cancelAdd');
    assert.equal(h.calls.at(-1).value.id, 'draft-a');
    assert.equal(h.get('accountDialog').open, false);
    assert.match(h.get('toast').textContent, /已取消添加/);
    h.emit({ addOutcome: { id: 'draft-a', ok: false, message: 'cancelled' } });
    assert.equal(h.get('accountDialog').open, false);
  }
});

test('a cancellation outcome published before the cancel reply closes the dialog only once', async () => {
  let h;
  h = fixture(
    async () => ({ ok: true, data: { id: 'draft-a', pending: true } }),
    async () => {
      h.emit({
        addOutcome: {
          id: 'draft-a',
          ok: false,
          message: '已取消添加，账号未保存。',
        },
      });
      return { ok: true, data: true };
    },
  );
  await h.submit();
  await h.get('closeDialog').onclick();
  assert.equal(h.get('accountDialog').open, false);
  assert.equal(h.get('accountDialog').closeCount, 1);
  assert.match(h.get('toast').textContent, /取消添加/);
});

test('there is no login-mode selector or browser field in the add payload, including rendered account rows', async () => {
  const h = fixture(async () => ({
    ok: true,
    data: { id: 'draft-a', pending: true },
  }));
  h.emit({ accounts: [{ id: 'existing', name: 'existing', status: 'idle' }] });
  assert.ok(!h.html.includes('accountBrowser'));
  assert.ok(!h.created.includes('select'));
  await h.submit();
  assert.deepEqual(Object.keys(h.calls[0].value), ['name', 'siteUrl', 'checkinMode']);
});

test('renaming still submits only the id and remark and closes on successful save', async () => {
  const h = fixture(async () => assert.fail('add called during rename'));
  vm.runInNewContext("openDialog({id:'existing',name:'old'})", h.context);
  h.get('accountName').value = 'new';
  await h.submit();
  assert.equal(h.calls[0].action, 'edit');
  assert.deepEqual(Object.keys(h.calls[0].value), ['id', 'name']);
  assert.equal(h.calls[0].value.id, 'existing');
  assert.equal(h.get('accountDialog').open, false);
});

test('the compact form preserves the URL and selected check-in mode across an add failure', async () => {
  const h = fixture(async () => ({ ok: false, error: 'fixture failed' }));
  assert.ok(!h.html.includes('id="dialogTitle"'));
  assert.ok(!h.html.includes('id="dialogNote"'));
  assert.ok(!h.html.includes('例如：主账号、备用账号'));
  assert.ok(!h.html.includes('<datalist'));
  assert.ok(h.html.includes('>AnyRouter</option>'));
  assert.ok(h.html.includes('>AgentRouter</option>'));
  assert.ok(!h.html.includes('<label for="accountSite">网址</label>'));
  assert.equal(h.get('accountSitePreset').value, 'https://anyrouter.top');
  h.get('accountSitePreset').value = 'https://agentrouter.org';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('accountCheckinMode').value, 'relogin');
  await h.submit();
  assert.equal(h.calls[0].value.siteUrl, 'https://agentrouter.org');
  assert.equal(h.calls[0].value.checkinMode, 'relogin');
  assert.equal(h.get('accountSitePreset').value, 'https://agentrouter.org');
  assert.equal(h.get('accountSitePreset').disabled, false);
  assert.equal(h.get('accountSite').disabled, true);
  assert.equal(h.get('customSiteField').classList.contains('hidden'), true);
  h.get('accountSitePreset').value = 'custom';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('customSiteField').classList.contains('hidden'), false);
  assert.equal(h.get('accountSite').disabled, false);
  h.get('accountSite').value = 'https://example.org/console';
  h.get('accountSite').oninput();
  await h.submit();
  assert.equal(h.calls[1].value.siteUrl, 'https://example.org/console');
  assert.equal(h.get('accountSitePreset').value, 'custom');
  assert.equal(h.get('accountSite').value, 'https://example.org/console');
  h.get('accountCheckinMode').value = 'api';
  h.get('accountCheckinMode').onchange();
  h.get('accountSitePreset').value = 'https://agentrouter.org';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('accountCheckinMode').value, 'api', 'an explicit user selection should persist');
  h.get('accountSitePreset').value = 'custom';
  h.get('accountSitePreset').onchange();
  assert.equal(h.get('accountSite').value, 'https://example.org/console', 'switching presets retains the custom URL');
});

function accountBadge(row) {
  return row.children[1].children[0].children.find((el) => el.className?.startsWith('badge '));
}

test('restricted accounts keep Chrome and manual retry available with compact badge-only hints', async () => {
  const h = fixture(async () => ({ ok: true }));
  const accounts = [
    {
      id: 'a',
      name: 'limited',
      status: 'rateLimited',
      message: '请切换节点或稍后重试。',
      coolingDown: true,
    },
    {
      id: 'b',
      name: 'blocked',
      status: 'blocked',
      message: '请切换节点或打开 Chrome 检查。',
      coolingDown: true,
    },
    {
      id: 'c',
      name: 'relogin',
      status: 'login',
      message: '请点击「打开 Chrome」重新登录。',
      coolingDown: false,
    },
  ];
  h.emit({
    accounts,
    labels: { rateLimited: '限流请换节点', blocked: '访问被拒绝', login: '需要重新登录', challenge: '需要网页验证' },
    logs: [
      { at: '2026-11-11T08:00:00.000Z', name: 'limited', status: 'rateLimited', message: '请切换节点或稍后重试。' },
      { at: '2026-11-11T08:01:00.000Z', name: 'verify', status: 'unknown', message: '请打开 Chrome 验证后重试。' },
    ],
    coolingDown: false,
    warning: '',
  });
  assert.equal(h.get('warning').classList.contains('hidden'), true);
  const rows = h.get('accountList').children;
  assert.equal(rows[0].children[1].children.length, 2, 'rateLimited row hides inline message paragraph');
  assert.equal(accountBadge(rows[0]).textContent, '限流请换节点');
  assert.equal(accountBadge(rows[0]).title, undefined);
  assert.equal(rows[1].children[1].children.length, 2, 'blocked row hides inline message paragraph');
  assert.equal(accountBadge(rows[1]).textContent, '访问被拒绝');
  assert.equal(accountBadge(rows[1]).title, undefined);
  assert.equal(rows[2].children[1].children.length, 2, 'all attention rows omit inline message paragraphs for uniform height');
  assert.equal(accountBadge(rows[2]).textContent, '需要重新登录');
  assert.equal(accountBadge(rows[2]).title, undefined);
  const logRows = h.get('logsList').children;
  assert.equal(logRows[0].children[1].children.length, 2, 'log row stays compact with account name, site tag and badge');
  assert.equal(logRows[0].lastChild.textContent, '需要网页验证');
  assert.equal(logRows[0].lastChild.title, undefined);
  assert.equal(logRows[1].lastChild.textContent, '限流请换节点');
  assert.equal(logRows[1].lastChild.title, undefined);
  assert.equal(rows[0].lastChild.children[0].disabled, false);
  assert.equal(rows[0].lastChild.children[1].disabled, false);
  assert.equal(rows[0].lastChild.children[1].textContent, '签到');
  assert.equal(rows[1].lastChild.children[1].textContent, '签到');
  assert.equal(h.get('checkAll').disabled, false);
  assert.equal(h.get('addAccount').disabled, false);
  assert.equal(h.get('checkAll').textContent, '↻ 全部签到');
  await rows[0].lastChild.children[0].listeners.get('click')();
  assert.equal(h.calls.at(-1).action, 'open');
  await rows[0].lastChild.children[1].listeners.get('click')();
  assert.equal(h.calls.at(-1).action, 'check');
  accounts[0].coolingDown = false;
  accounts[0].lastSuccessDay = '2026-11-11';
  h.emit({ accounts, warning: '已从最近一次有效配置恢复。' });
  assert.equal(h.get('warning').classList.contains('hidden'), false);
  assert.equal(h.get('warning').textContent, '已从最近一次有效配置恢复。');
  h.emit({ accounts, warning: '' });
  assert.equal(h.get('warning').classList.contains('hidden'), true);
  assert.equal(h.get('accountList').children[0].lastChild.children[1].textContent, '✓');
  assert.equal(h.get('accountList').children[0].lastChild.children[1].disabled, true);
});

test('account order uses arrows, disables edge moves, and sends the selected account and direction', async () => {
  const h = fixture(async () => ({ ok: true, data: { moved: true } }));
  const accounts = [
    { id: 'a', name: 'first', lastSuccessDay: '2026-11-11' },
    { id: 'b', name: 'second' },
    { id: 'c', name: 'third' },
  ];
  h.emit({ accounts });
  const arrows = h.get('accountList').children.map((row) => row.lastChild.children[3].children);
  assert.deepEqual(
    arrows.map((pair) => pair.map((button) => button.textContent)),
    [
      ['↑', '↓'],
      ['↑', '↓'],
      ['↑', '↓'],
    ],
  );
  assert.equal(arrows[0][0].disabled, true);
  assert.equal(arrows[0][1].disabled, false);
  assert.equal(arrows[2][0].disabled, false);
  assert.equal(arrows[2][1].disabled, true);
  await arrows[1][0].listeners.get('click')();
  assert.deepEqual({ ...h.calls.at(-1).value }, { id: 'b', direction: 'up' });
  assert.equal(h.calls.at(-1).action, 'moveAccount');
  await arrows[1][1].listeners.get('click')();
  assert.deepEqual({ ...h.calls.at(-1).value }, { id: 'b', direction: 'down' });
  h.emit({ accounts, busy: true });
  assert.ok(
    h.get('accountList').children.every((row) => row.lastChild.children[3].children.every((button) => button.disabled)),
  );
});

test('account results update during check-all and completion restores the final button state', () => {
  const h = fixture(async () => ({ ok: true }));
  const accounts = [
    {
      id: 'a',
      name: 'confirmed',
      status: 'success',
      lastSuccessDay: '2026-11-11',
    },
    {
      id: 'b',
      name: 'working',
      status: 'running',
      message: '正在核对官网签到结果…',
    },
  ];
  h.emit({ accounts, busy: true, labels: { running: '处理中' } });
  const rows = h.get('accountList').children;
  assert.equal(h.get('completed').textContent, 1);
  assert.equal(rows[0].lastChild.children[1].textContent, '✓');
  assert.equal(rows[0].lastChild.children[1].disabled, true);
  assert.equal(accountBadge(rows[1]).textContent, '处理中');
  assert.equal(h.get('checkAll').textContent, '处理中…');
  assert.equal(h.get('checkAll').disabled, true);
  accounts[1].status = 'success';
  accounts[1].lastSuccessDay = '2026-11-11';
  h.emit({ accounts, busy: false });
  assert.equal(h.get('completed').textContent, 2);
  assert.ok(
    h
      .get('accountList')
      .children.every(
        (row) => row.lastChild.children[1].textContent === '✓' && row.lastChild.children[1].disabled,
      ),
  );
  assert.equal(h.get('checkAll').textContent, '今日全部完成');
  assert.equal(h.get('checkAll').disabled, true);
});

test('unchanged rows and logs retain DOM nodes while stop stays available during a run', async () => {
  const h = fixture(async () => ({ ok: true, data: true }));
  const accounts = [
    { id: 'a', name: 'A', busy: true, status: 'running' },
    { id: 'b', name: 'B', busy: false, status: 'idle' },
  ];
  h.emit({ accounts, busy: true, batch: { active: true, stopRequested: false } });
  const list = h.get('accountList'),
    second = list.children[1],
    log = h.get('logsList').children[0],
    created = h.created.length;
  h.emit({ accounts, busy: true, batch: { active: true, stopRequested: false } });
  assert.equal(h.created.length, created);
  assert.equal(h.get('stopBatch').disabled, false);
  assert.equal(h.get('stopBatch').classList.contains('hidden'), false);
  assert.equal(h.get('stopBatch').textContent, '停止签到');
  assert.equal(h.get('checkAll').classList.contains('hidden'), true);
  h.emit({ accounts: [{ ...accounts[0], message: 'retrying' }, accounts[1]], busy: true, batch: { active: true } });
  assert.equal(list.children[1], second);
  assert.equal(h.get('logsList').children[0], log);
  const actions = second.children.at(-1);
  assert.equal(actions.children[0].disabled, false);
  assert.equal(actions.children[2].disabled, false);
  await h.get('stopBatch').onclick();
  assert.equal(h.calls.at(-1).action, 'stopBatch');
  h.emit({ accounts, busy: true, batch: { active: true, stopRequested: true } });
  assert.equal(h.get('stopBatch').disabled, true);
  assert.equal(h.get('stopBatch').textContent, '正在停止…');
  assert.equal(h.get('checkAll').classList.contains('hidden'), true);
  h.emit({ accounts, busy: false, batch: null });
  assert.equal(h.get('stopBatch').classList.contains('hidden'), true);
  assert.equal(h.get('checkAll').classList.contains('hidden'), false);
});

test('inline header summary replaces stat cards, filters attention accounts, and surfaces next schedule on accounts tab', () => {
  const h = fixture(async () => ({ ok: true }));
  assert.equal(h.html.includes('class="stats"'), false);
  const accounts = [
    { id: 'done', name: '已完成', status: 'success', lastSuccessDay: '2026-11-11' },
    { id: 'err', name: '需登录', status: 'login', lastSuccessDay: '' },
    { id: 'idle', name: '未签到', status: 'idle', lastSuccessDay: '' },
  ];
  h.emit({ accounts, nextRun: '下次执行：2026-11-12 19:00' });
  assert.equal(h.get('total').textContent, 3);
  assert.equal(h.get('todayTotal').textContent, 3);
  assert.equal(h.get('completed').textContent, 1);
  assert.equal(h.get('attention').textContent, 1);
  assert.equal(h.get('todayProgress').classList.contains('hidden'), false);
  assert.equal(h.get('todayProgress').classList.contains('is-done'), false);
  assert.equal(h.get('filterAttention').classList.contains('hidden'), false);
  assert.equal(h.get('scheduleSummary').textContent, '下次定时 明日 19:00');
  assert.equal(h.get('scheduleSummary').classList.contains('hidden'), false);

  h.get('filterAttention').onclick();
  assert.equal(h.get('accountList').children.length, 1);
  assert.equal(h.get('accountList').classList.contains('is-filtered'), true);
  assert.equal(h.get('filterAttention').classList.contains('active'), true);
  assert.equal(h.get('accountList').children[0].children[1].children[0].children[0].textContent, '需登录');

  h.emit({
    accounts: accounts.map((a) => ({ ...a, status: 'success', lastSuccessDay: '2026-11-11' })),
    nextRun: '下次执行：2026-11-11 19:00',
  });
  assert.equal(h.get('filterAttention').classList.contains('hidden'), true);
  assert.equal(h.get('filterAll').classList.contains('active'), true);
  assert.equal(h.get('accountList').classList.contains('is-filtered'), false);
  assert.equal(h.get('accountList').children.length, 3);
  assert.equal(h.get('todayProgress').classList.contains('is-done'), true);
  assert.equal(h.get('scheduleSummary').textContent, '下次定时 今日 19:00');

  vm.runInNewContext("switchTab('settings')", h.context);
  assert.equal(h.get('scheduleSummary').classList.contains('hidden'), true);
  vm.runInNewContext("switchTab('accounts')", h.context);
  assert.equal(h.get('scheduleSummary').classList.contains('hidden'), false);
});

test('check-in logs show per-site badges and dynamically filter by preset, custom and future sites', () => {
  const h = fixture(async () => ({ ok: true }));
  h.emit({ accounts: [], logs: [] });
  assert.equal(h.get('logPanelHeading').classList.contains('hidden'), true);
  assert.equal(h.get('logSiteFilters').children.length, 0);

  const accounts = [
    { id: 'a1', name: '一号', siteUrl: 'https://anyrouter.top' },
    { id: 'a2', name: '二号', siteUrl: 'https://agentrouter.org' },
    { id: 'a3', name: '三号', siteUrl: 'https://newsite.example.com/console' },
  ];
  const logs = [
    // Legacy log without siteUrl falls back to matching account siteUrl.
    { id: 'l1', accountId: 'a1', name: '一号', status: 'success', at: '2026-11-11T01:00:00Z' },
    { id: 'l2', accountId: 'a2', name: '二号', siteUrl: 'https://agentrouter.org', status: 'error', message: '失败', at: '2026-11-11T01:01:00Z' },
    { id: 'l3', accountId: 'a3', name: '三号', siteUrl: 'https://newsite.example.com', status: 'already', at: '2026-11-11T01:02:00Z' },
    { id: 'l4', accountId: 'a1', name: '一号', siteUrl: 'https://anyrouter.top', status: 'already', at: '2026-11-11T01:03:00Z' },
  ];
  h.emit({ accounts, logs, labels: { success: '今日已签到', already: '今日已签到', error: '签到未完成' } });

  assert.equal(h.get('logPanelHeading').classList.contains('hidden'), false);
  const filterLabels = () =>
    h.get('logSiteFilters').children.map((btn) => ({
      label: btn.children.at(-2).textContent,
      count: btn.children.at(-1).textContent,
      active: btn.className.includes('active'),
    }));
  assert.deepEqual(filterLabels(), [
    { label: '全部', count: '4', active: true },
    { label: 'AnyRouter', count: '2', active: false },
    { label: 'AgentRouter', count: '1', active: false },
    { label: 'newsite.example.com', count: '1', active: false },
  ]);
  const renderedSites = () => h.get('logsList').children.map((row) => row.children[1].children[1].textContent);
  assert.deepEqual(renderedSites(), ['AnyRouter', 'newsite.example.com', 'AgentRouter', 'AnyRouter']);

  // Filter by custom site.
  h.get('logSiteFilters').children[3].onclick();
  assert.deepEqual(renderedSites(), ['newsite.example.com']);
  assert.equal(h.get('logSiteFilters').children[3].className.includes('active'), true);

  // Filter by AgentRouter.
  h.get('logSiteFilters').children[2].onclick();
  assert.deepEqual(renderedSites(), ['AgentRouter']);

  // Future preset site passed from state.sites is recognized automatically without code changes.
  h.emit({
    sites: [
      { origin: 'https://anyrouter.top', host: 'anyrouter.top', name: 'AnyRouter', className: 'site-anyrouter' },
      { origin: 'https://agentrouter.org', host: 'agentrouter.org', name: 'AgentRouter', className: 'site-agentrouter' },
      { origin: 'https://newsite.example.com', host: 'newsite.example.com', name: 'NewSite', className: 'site-newsite' },
    ],
    accounts,
    logs: [logs[0], logs[2]], // AgentRouter logs removed while AgentRouter filter was active -> resets to 'all'.
    labels: { success: '今日已签到', already: '今日已签到' },
  });
  assert.deepEqual(filterLabels(), [
    { label: '全部', count: '2', active: true },
    { label: 'AnyRouter', count: '1', active: false },
    { label: 'NewSite', count: '1', active: false },
  ]);
  assert.deepEqual(renderedSites(), ['NewSite', 'AnyRouter']);
});


