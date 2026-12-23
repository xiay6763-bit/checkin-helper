'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadSettingsRenderer({ callImpl } = {}) {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const elements = new Map();
  const calls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let onState = null;

  const makeNode = (tag = 'div', dataset = {}) => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      dataset: { ...dataset },
      value: '',
      checked: false,
      disabled: false,
      open: false,
      textContent: '',
      children: [],
      style: {},
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => (force === undefined ? (classes.has(name) ? classes.delete(name) : classes.add(name)) : force ? classes.add(name) : classes.delete(name)),
        contains: (name) => classes.has(name),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      insertBefore(child, ref) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        const refIdx = ref ? this.children.indexOf(ref) : -1;
        if (refIdx >= 0) this.children.splice(refIdx, 0, child);
        else this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {}, ...event });
      },
      click() {
        this.dispatch('click');
        if (typeof this.onclick === 'function') return this.onclick();
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      focus() {},
    };
  };

  const browserButtons = ['chrome', 'edge'].map((v) => makeNode('button', { browserValue: v }));
  const themeButtons = ['system', 'light', 'dark'].map((v) => makeNode('button', { themeValue: v }));
  const get = (id) => {
    assert.ok(ids.has(id), `missing id ${id}`);
    if (!elements.has(id)) elements.set(id, makeNode('element'));
    return elements.get(id);
  };

  const doc = {
    hidden: false,
    documentElement: { dataset: {} },
    getElementById: get,
    querySelectorAll: (sel) =>
      sel === '[data-browser-value]' ? browserButtons : sel === '[data-theme-value]' ? themeButtons : [],
    createElement: (tag) => makeNode(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const win = {
    helper: {
      onState(fn) {
        onState = fn;
      },
      call: async (action, value) => {
        if (action === 'state') return new Promise(() => {});
        calls.push({ action, value });
        if (callImpl) return callImpl(action, value);
        if (action === 'settings') return { ok: true, data: value };
        return { ok: true, data: true };
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), {
    document: doc,
    window: win,
    console,
    URL,
    Promise,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });

  const emitState = (overrides = {}) =>
    onState({
      today: '2026-12-23',
      accounts: [],
      logs: [],
      labels: {},
      busy: false,
      adding: false,
      nextRun: '',
      warning: '',
      settings: {
        proxyMode: 'system',
        proxyServer: '',
        dailyEnabled: false,
        dailyTime: '17:00',
        startupEnabled: true,
        notificationsEnabled: true,
        autoLaunchEnabled: false,
        browser: 'chrome',
        theme: 'system',
      },
      ...overrides,
    });

  return {
    html,
    get,
    calls,
    browserButtons,
    themeButtons,
    emitState,
    doc,
    triggerDoc: (type) => {
      for (const fn of docListeners.get(type) || []) fn();
    },
    triggerWin: (type) => {
      for (const fn of winListeners.get(type) || []) fn();
    },
    flushTimers: (minDelay = 0) => {
      for (const [id, entry] of [...timers]) {
        if (entry.delay >= minDelay) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingDelayTimers: (delay) => [...timers.values()].filter((t) => t.delay === delay).length,
  };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('settings auto-save immediately on switch and segmented picker changes without a save button', async () => {
  const h = loadSettingsRenderer();
  assert.doesNotMatch(h.html, /保存设置/);
  h.emitState();

  h.get('dailyEnabled').checked = true;
  h.get('settingsForm').dispatch('change', { target: h.get('dailyEnabled') });
  await flushMicrotasks();

  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].action, 'settings');
  assert.equal(h.calls[0].value.dailyEnabled, true);
  assert.equal(h.get('toast').textContent, '');

  h.themeButtons[2].click();
  await flushMicrotasks();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].value.theme, 'dark');

  h.browserButtons[1].click();
  await flushMicrotasks();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].value.browser, 'edge');
});

test('dailyTime input debounces edits, skips incomplete values, and flushes immediately on blur or hide', async () => {
  const h = loadSettingsRenderer();
  h.emitState({
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: true,
      dailyTime: '17:00',
      startupEnabled: true,
      notificationsEnabled: true,
      autoLaunchEnabled: false,
      browser: 'chrome',
      theme: 'system',
    },
  });

  // Incomplete value never triggers save.
  h.get('dailyTime').value = '';
  h.get('settingsForm').dispatch('input', { target: h.get('dailyTime') });
  assert.equal(h.calls.length, 0);
  assert.equal(h.pendingDelayTimers(400), 0);

  // Blur on an incomplete value restores the last saved time.
  h.get('dailyTime').dispatch('blur');
  assert.equal(h.get('dailyTime').value, '17:00');
  assert.equal(h.calls.length, 0);

  // Rapid valid edits debounce into a single save.
  h.get('dailyTime').value = '01:00';
  h.get('settingsForm').dispatch('input', { target: h.get('dailyTime') });
  h.get('dailyTime').value = '19:00';
  h.get('settingsForm').dispatch('change', { target: h.get('dailyTime') });
  assert.equal(h.calls.length, 0);
  assert.equal(h.pendingDelayTimers(400), 1);

  // Hiding the window (closing to tray) flushes pending time immediately.
  h.doc.hidden = true;
  h.triggerDoc('visibilitychange');
  await flushMicrotasks();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].value.dailyTime, '19:00');
  assert.equal(h.pendingDelayTimers(400), 0);

  // Debounce timer also saves when user stays on page.
  h.get('dailyTime').value = '20:30';
  h.get('settingsForm').dispatch('input', { target: h.get('dailyTime') });
  assert.equal(h.calls.length, 1);
  h.flushTimers(400);
  await flushMicrotasks();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].value.dailyTime, '20:30');
});

test('failed settings auto-save rolls controls back to the last persisted state', async () => {
  const h = loadSettingsRenderer({
    callImpl: async (action) => {
      if (action === 'settings') return { ok: false, error: '请先完成或取消当前操作，再保存设置。' };
      return { ok: true, data: true };
    },
  });
  h.emitState();

  h.get('dailyEnabled').checked = true;
  h.get('settingsForm').dispatch('change', { target: h.get('dailyEnabled') });
  await flushMicrotasks();

  assert.equal(h.calls.length, 1);
  assert.equal(h.get('dailyEnabled').checked, false);
  assert.equal(h.get('toast').textContent, '请先完成或取消当前操作，再保存设置。');
});

test('rapid concurrent setting toggles serialize and persist the latest state', async () => {
  let releaseFirst;
  let attempt = 0;
  const h = loadSettingsRenderer({
    callImpl: async (action, value) => {
      if (action === 'settings') {
        attempt++;
        if (attempt === 1) {
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { ok: true, data: value };
      }
      return { ok: true, data: true };
    },
  });
  h.emitState();

  h.get('dailyEnabled').checked = true;
  h.get('settingsForm').dispatch('change', { target: h.get('dailyEnabled') });
  h.get('autoLaunchEnabled').checked = true;
  h.get('settingsForm').dispatch('change', { target: h.get('autoLaunchEnabled') });

  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].value.dailyEnabled, true);
  assert.equal(h.calls[0].value.autoLaunchEnabled, false);

  releaseFirst();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].value.dailyEnabled, true);
  assert.equal(h.calls[1].value.autoLaunchEnabled, true);
  assert.equal(h.get('dailyEnabled').checked, true);
  assert.equal(h.get('autoLaunchEnabled').checked, true);
});
