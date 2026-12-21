const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture } = require('./main-fixture.cjs');

test('Windows taskbar uses its own icon resource before showing the 850px window', async () => {
  const execPath = 'D:\\应用目录\\签到助手 新版\\签到助手.exe';
  const h = await fixture({ execPath });
  assert.equal(h.windowOptions.height, 850);
  assert.equal(h.windowOptions.show, false);
  assert.equal(path.basename(h.windowOptions.icon), 'icon.png');
  assert.equal(h.windowAppDetails.appId, 'local.checkin.helper');
  assert.equal(h.windowAppDetails.appIconPath, path.resolve(__dirname, '../app/taskbar.ico'));
  assert.equal(h.windowAppDetails.appIconIndex, 0);
  assert.equal(h.windowAppDetails.relaunchCommand, `"${execPath}"`);
  assert.equal(h.windowAppDetails.relaunchDisplayName, '签到助手');
});
