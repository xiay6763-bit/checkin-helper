'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { partitionFor, siteFor, sitePolicy } = require('./core.cjs');
const { atomicWriteFile } = require('./atomic-file.cjs');

function validateLoginInput(account, input) {
  if (!sitePolicy(account).supportsPasswordLogin || new URL(siteFor(account)).protocol !== 'https:')
    throw new Error('用户名登录仅支持 AgentRouter HTTPS 官网。');
  const username = typeof input?.username === 'string' ? input.username.trim() : '';
  const password = typeof input?.password === 'string' ? input.password : '';
  if (!username || username.length > 200 || /[\r\n\0]/.test(username)) throw new Error('请输入有效的官网用户名。');
  if (!password || password.length > 1024) throw new Error('请输入密码（最长 1024 个字符）。');
  return { username, password };
}
function validateCredentials(account, input) {
  if (!Number.isInteger(account.siteUserId) || account.siteUserId <= 0)
    throw new Error('请先通过 HTTPS 官网登录并添加此账号。');
  const credentials = validateLoginInput(account, input);
  if (
    account.username &&
    credentials.username !== account.username &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(credentials.username)
  )
    throw new Error('用户名与此账号已确认的官网用户名不一致，请使用原用户名或登录邮箱。');
  return credentials;
}

class LoginCredentials {
  constructor(dataDir, encryption, fileSystem = fs) {
    this.root = path.join(dataDir, 'login-credentials');
    this.encryption = encryption;
    this.fs = fileSystem;
    this.presence = new Map();
  }
  file(account) {
    partitionFor(account.id);
    return path.join(this.root, `${account.id}.json`);
  }
  metadata(account) {
    try {
      const value = JSON.parse(this.fs.readFileSync(this.file(account), 'utf8'));
      return value.version === 1 &&
        value.accountId === account.id &&
        value.siteUrl === siteFor(account) &&
        value.siteUserId === account.siteUserId &&
        typeof value.encryptedCredentials === 'string' &&
        value.encryptedCredentials
        ? value
        : null;
    } catch {
      return null;
    }
  }
  has(account) {
    const siteUrl = siteFor(account);
    const cached = this.presence.get(account.id);
    if (cached && cached.siteUrl === siteUrl && cached.siteUserId === account.siteUserId) return cached.present;
    const present = !!this.metadata(account);
    this.presence.set(account.id, { siteUrl, siteUserId: account.siteUserId, present });
    return present;
  }
  save(account, input) {
    const credentials = validateCredentials(account, input);
    if (!this.encryption?.isEncryptionAvailable()) throw new Error('Windows 加密服务不可用，未保存密码。');
    const payload = {
      accountId: account.id,
      siteUrl: siteFor(account),
      siteUserId: account.siteUserId,
      ...credentials,
    };
    const encryptedCredentials = this.encryption.encryptString(JSON.stringify(payload)).toString('base64');
    const file = this.file(account);
    this.fs.mkdirSync(this.root, { recursive: true });
    atomicWriteFile(
      file,
      JSON.stringify({
        version: 1,
        accountId: account.id,
        siteUrl: payload.siteUrl,
        siteUserId: payload.siteUserId,
        encryptedCredentials,
      }),
      this.fs,
    );
    this.presence.set(account.id, {
      siteUrl: payload.siteUrl,
      siteUserId: payload.siteUserId,
      present: true,
    });
  }
  read(account) {
    const metadata = this.metadata(account);
    if (!metadata) return null;
    try {
      if (!this.encryption?.isEncryptionAvailable()) throw new Error('encryption unavailable');
      const value = JSON.parse(this.encryption.decryptString(Buffer.from(metadata.encryptedCredentials, 'base64')));
      if (
        value.accountId !== account.id ||
        value.siteUrl !== siteFor(account) ||
        value.siteUserId !== account.siteUserId
      )
        throw new Error('account mismatch');
      return validateCredentials(account, value);
    } catch {
      throw new Error('已保存的登录密码无法读取，请点击「打开 Chrome」重新登录。');
    }
  }
  remove(account) {
    this.fs.rmSync(this.file(account), { force: true });
    this.presence.delete(account.id);
  }
}
module.exports = { LoginCredentials, validateCredentials, validateLoginInput };
