'use strict';
const { siteFor, sitePolicy } = require('./core.cjs');
const { validateLoginInput } = require('./login-credentials.cjs');
const { classifyPasswordLogin } = require('./password-login.cjs');

// Exists only while adding an account through the app-owned website window.
// It never queries Chrome's password store or a third-party login endpoint.
class WebsiteLoginCapture {
  static async start(connection, account, { enabled = false, now = Date.now } = {}) {
    let allowed = false;
    try {
      allowed =
        enabled === true &&
        sitePolicy(account).supportsPasswordLogin &&
        new URL(siteFor(account)).protocol === 'https:';
    } catch {
      allowed = false;
    }
    if (!allowed) {
      connection.close();
      throw new Error('未启用本次官网登录密码保存。');
    }
    const capture = new WebsiteLoginCapture(connection, account, now);
    try {
      // Do not request POST bodies as part of general browser network events.
      // Read one body separately only after validating the exact site endpoint.
      await connection.call(
        'Network.enable',
        {
          maxPostDataSize: 0,
          maxResourceBufferSize: 262144,
          maxTotalBufferSize: 1048576,
        },
        5000,
      );
      return capture;
    } catch {
      capture.stop();
      throw new Error('未能启用本次官网登录密码保存，请重新添加。');
    }
  }
  constructor(connection, account, now) {
    this.connection = connection;
    this.account = account;
    this.origin = siteFor(account);
    this.now = now;
    this.requests = new Map();
    this.confirmed = null;
    this.stopped = false;
    this.taking = false;
    this.attempt = 0;
    if (typeof connection.onEvent === 'function' && typeof connection.onClose === 'function') {
      this.unsubEvent = connection.onEvent((method, params) => {
        if (!this.stopped) this.handle({ method, params });
      });
      this.unsubClose = connection.onClose(() => this.stop());
    } else {
      const listener = (event) => {
        if (this.stopped) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        this.handle(message);
      };
      const closed = () => this.stop();
      connection.socket.addEventListener('message', listener);
      connection.socket.addEventListener('close', closed);
      this.unsubEvent = () => connection.socket.removeEventListener('message', listener);
      this.unsubClose = () => connection.socket.removeEventListener('close', closed);
    }
  }
  isLoginUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === this.origin && url.pathname === '/api/user/login' && !url.username && !url.password;
    } catch {
      return false;
    }
  }
  discard(id, request = this.requests.get(id)) {
    if (!request || this.requests.get(id) !== request) return;
    this.requests.delete(id);
    request.finish();
  }
  handle({ method, params = {} }) {
    const id = params.requestId;
    if (method === 'Network.requestWillBeSent') {
      if (params.redirectResponse) {
        this.discard(id);
        return;
      }
      if (params.request?.method !== 'POST' || !this.isLoginUrl(params.request?.url)) return;
      if (this.taking) return;
      this.confirmed = null;
      for (const key of this.requests.keys()) this.discard(key);
      const request = { started: this.now(), attempt: ++this.attempt };
      request.done = new Promise((resolve) => {
        request.finish = resolve;
      });
      this.requests.set(id, request);
      request.credentials = this.connection
        .call('Network.getRequestPostData', { requestId: id }, 5000)
        .then(({ postData }) => {
          if (
            this.stopped ||
            this.requests.get(id) !== request ||
            typeof postData !== 'string' ||
            postData.length > 16384
          )
            return null;
          try {
            return validateLoginInput(this.account, JSON.parse(postData));
          } catch {
            return null;
          }
        })
        .catch(() => null);
    } else if (method === 'Network.responseReceived') {
      const request = this.requests.get(id);
      if (!request) return;
      if (!this.isLoginUrl(params.response?.url)) {
        this.discard(id);
        return;
      }
      request.response = {
        status: params.response.status,
        contentType: params.response.mimeType || '',
      };
    } else if (method === 'Network.loadingFailed') this.discard(id);
    else if (method === 'Network.loadingFinished') {
      const request = this.requests.get(id);
      if (!request) return;
      if (request.finishing) return;
      request.finishing = true;
      void this.confirm(id, request).catch(() => {});
    }
  }
  async confirm(id, request) {
    try {
      if (!request.response || request.response.status < 200 || request.response.status >= 300) return;
      const [credentials, response] = await Promise.all([
        request.credentials,
        this.connection.call('Network.getResponseBody', { requestId: id }, 5000),
      ]);
      if (
        this.stopped ||
        this.requests.get(id) !== request ||
        !credentials ||
        this.now() - request.started > 120000 ||
        typeof response.body !== 'string' ||
        response.body.length > 300000
      )
        return;
      const body = response.base64Encoded ? Buffer.from(response.body, 'base64').toString('utf8') : response.body;
      const identity = classifyPasswordLogin({ ...request.response, body });
      if (
        request.attempt === this.attempt &&
        identity.status === 'authenticated' &&
        Number.isInteger(identity.userId) &&
        identity.userId > 0
      ) {
        this.confirmed = {
          userId: identity.userId,
          credentials,
          at: this.now(),
        };
      }
    } finally {
      this.discard(id, request);
    }
  }
  async take(userId) {
    if (this.stopped || this.taking) return null;
    this.taking = true;
    // /self can finish before CDP delivers loadingFinished. Wait for already
    // observed login requests as well as response reads, with a bounded timeout.
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...this.requests.values()].map((request) => request.done)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const age = this.confirmed ? this.now() - this.confirmed.at : Infinity;
    const result =
      !this.stopped && this.confirmed?.userId === userId && age >= 0 && age < 120000
        ? this.confirmed.credentials
        : null;
    this.stop();
    return result;
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const id of this.requests.keys()) this.discard(id);
    this.confirmed = null;
    this.unsubEvent?.();
    this.unsubClose?.();
    this.connection.close();
  }
}
module.exports = { WebsiteLoginCapture };
