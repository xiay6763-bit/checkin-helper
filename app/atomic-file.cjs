'use strict';
const fs = require('node:fs');

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [15, 30, 60, 120];
const sleepBuffer = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function pauseSync(ms) {
  if (sleepBuffer) {
    try {
      Atomics.wait(sleepBuffer, 0, 0, ms);
      return;
    } catch {}
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

function atomicWriteFile(file, value, fileSystem = fs, { retryDelays = RETRY_DELAYS_MS } = {}) {
  const temporary = `${file}.tmp`;
  let renamed = false;
  try {
    fileSystem.writeFileSync(temporary, value, 'utf8');
    for (let attempt = 0; ; attempt++) {
      try {
        fileSystem.renameSync(temporary, file);
        renamed = true;
        return;
      } catch (error) {
        if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= retryDelays.length) throw error;
        pauseSync(retryDelays[attempt]);
      }
    }
  } finally {
    if (!renamed) {
      try {
        fileSystem.rmSync?.(temporary, { force: true });
      } catch {}
    }
  }
}

module.exports = { atomicWriteFile };
