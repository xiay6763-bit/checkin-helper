'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SENSITIVE_KEY_RE = /(?:pass(?:word)?|cookie|token|secret|auth(?:orization)?|credential|session)/i;
const SENSITIVE_VALUE_RE =
  /\b(?:bearer\s+[a-z0-9._~+/=-]+|(?:password|passwd|token|secret|cookie|authorization|session(?:id)?)\s*[:=]\s*[^\s,;'"&]+)/gi;

function sanitizeLogText(value, max = 300) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(SENSITIVE_VALUE_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function sanitizeFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
  const clean = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    if (SENSITIVE_KEY_RE.test(key)) {
      clean[key] = '[redacted]';
      continue;
    }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      clean[key] = value;
    } else if (typeof value === 'string') {
      clean[key] = sanitizeLogText(value, 180);
    }
  }
  return Object.keys(clean).length ? clean : undefined;
}

class DiagnosticLog {
  constructor(
    dataDir,
    { enabled = true, maxBytes = 512 * 1024, fileSystem = fs, now = () => new Date() } = {},
  ) {
    this.enabled = enabled;
    this.maxBytes = maxBytes;
    this.fs = fileSystem;
    this.now = now;
    this.file = dataDir ? path.join(dataDir, 'diagnostic.log') : '';
    this.backupFile = this.file ? `${this.file}.1` : '';
    this.dirEnsured = false;
  }

  rotateIfNeeded(incomingBytes) {
    if (!this.file || this.maxBytes <= 0) return;
    let size = 0;
    try {
      size = this.fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size + incomingBytes <= this.maxBytes) return;
    try {
      this.fs.rmSync(this.backupFile, { force: true });
      this.fs.renameSync(this.file, this.backupFile);
    } catch {
      // Best-effort rotation; ignore locked file errors.
    }
  }

  write(level, event, detail = '', fields = null) {
    if (!this.enabled || !this.file) return;
    const entry = {
      at: this.now().toISOString(),
      level: sanitizeLogText(level || 'info', 16).toLowerCase(),
      event: sanitizeLogText(event || 'event', 64),
      ...(detail ? { detail: sanitizeLogText(detail, 300) } : {}),
    };
    const cleanFields = sanitizeFields(fields);
    if (cleanFields) entry.fields = cleanFields;
    const line = `${JSON.stringify(entry)}\n`;
    try {
      if (!this.dirEnsured) {
        this.fs.mkdirSync(path.dirname(this.file), { recursive: true });
        this.dirEnsured = true;
      }
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      this.fs.appendFileSync(this.file, line, 'utf8');
    } catch {
      this.dirEnsured = false;
      // Diagnostic logging must never disrupt check-in or UI.
    }
  }

  info(event, detail, fields) {
    this.write('info', event, detail, fields);
  }

  warn(event, detail, fields) {
    this.write('warn', event, detail, fields);
  }

  error(event, detail, fields) {
    this.write('error', event, detail, fields);
  }
}

module.exports = { DiagnosticLog, sanitizeLogText, sanitizeFields };
