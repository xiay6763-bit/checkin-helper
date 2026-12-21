'use strict';
const { safeMessage } = require('./core.cjs');
const { abortError, normalUserAgent, throwIfAborted } = require('./network.cjs');

class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closeListeners = new Set();
    this.closed = false;
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        pending.cleanup();
        if (message.error) {
          const error = new Error(`Chrome 操作失败（${pending.method}）：${safeMessage(message.error.message, 160)}`);
          error.code = 'CDP_COMMAND_FAILED';
          error.method = pending.method;
          error.protocolCode = message.error.code;
          pending.reject(error);
        } else pending.resolve(message.result || {});
        return;
      }
      if (!message.method || !this.eventListeners.size) return;
      const params = message.params || {};
      for (const listener of [...this.eventListeners]) {
        if (listener.sessionId !== undefined && message.sessionId !== listener.sessionId) continue;
        Promise.resolve(listener.handler(message.method, params)).catch(() => {});
      }
    });
    socket.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        pending.cleanup();
        pending.reject(Object.assign(new Error('Chrome 窗口已关闭。'), { code: 'CDP_CLOSED' }));
      }
      this.pending.clear();
      for (const listener of [...this.closeListeners]) {
        try {
          listener();
        } catch {}
      }
      this.eventListeners.clear();
      this.closeListeners.clear();
    });
  }
  onEvent(handler, { sessionId } = {}) {
    if (this.closed) return () => {};
    const entry = { handler, sessionId };
    this.eventListeners.add(entry);
    return () => this.eventListeners.delete(entry);
  }
  onClose(handler) {
    if (this.closed) return () => {};
    this.closeListeners.add(handler);
    return () => this.closeListeners.delete(handler);
  }
  static async connect(url, port) {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'ws:' ||
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      Number(parsed.port) !== port ||
      !parsed.pathname.startsWith('/devtools/')
    )
      throw new Error('无效的浏览器连接。');
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('Chrome 连接超时'));
      }, 4000);
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('Chrome 连接失败'));
        },
        { once: true },
      );
    });
    return new CdpConnection(socket);
  }
  call(method, params = {}, timeout = this.defaultTimeout ?? 26000, sessionId = undefined, signal = this.signal) {
    return new Promise((resolve, reject) => {
      throwIfAborted(signal);
      if (this.closed) {
        reject(Object.assign(new Error('Chrome 窗口已关闭。'), { code: 'CDP_CLOSED' }));
        return;
      }
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.get(id)?.cleanup();
        this.pending.delete(id);
        reject(new Error('Chrome 页面响应超时。'));
      }, timeout);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        this.pending.delete(id);
        cleanup();
        reject(abortError());
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve, reject, method, cleanup });
      try {
        this.socket.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      } catch (error) {
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  async evaluate(expression, sessionId = undefined, signal = this.signal, timeout = this.defaultTimeout ?? 26000) {
    const result = await this.call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeout,
      sessionId,
      signal,
    );
    if (result.exceptionDetails) throw new Error('网页正在跳转，请稍后重试。');
    return result.result?.value;
  }
  close() {
    this.socket.close();
  }
}

async function createHiddenTarget(
  runtime,
  { connect = CdpConnection.connect, hiddenTargets = new Set(), signal, renderIfHeadless = false, label = '后台页面' } = {},
) {
  throwIfAborted(signal);
  const browser = await connect(runtime.browserUrl, runtime.port);
  let targetId, closing;
  const close = () => {
    closing ??= (async () => {
      try {
        // Cleanup is deliberately unscoped and must still run after cancellation.
        if (targetId) await browser.call('Target.closeTarget', { targetId }).catch(() => {});
      } finally {
        if (targetId) hiddenTargets.delete(targetId);
        browser.close();
      }
    })();
    return closing;
  };
  try {
    throwIfAborted(signal);
    // Chrome rejects hidden targets if newWindow is supplied, even as false.
    // Finish creation before checking cancellation so cleanup always knows the ID.
    ({ targetId } = await browser.call('Target.createTarget', {
      url: 'about:blank',
      ...(renderIfHeadless && runtime.background ? { background: false } : { background: true, hidden: true }),
    }));
    if (!targetId) throw new Error(`${label}未能创建，请重试。`);
    hiddenTargets.add(targetId);
    throwIfAborted(signal);
    const { sessionId } = await browser.call('Target.attachToTarget', { targetId, flatten: true });
    if (!sessionId) throw new Error(`${label}未能连接，请重试。`);
    throwIfAborted(signal);
    return {
      id: targetId,
      connection: {
        call: (method, params, timeout) => browser.call(method, params, timeout, sessionId, signal),
        browserCall: (method, params, timeout) => browser.call(method, params, timeout, undefined, signal),
        evaluate: (expression) => browser.evaluate(expression, sessionId, signal),
        onProtocolEvent: (handler) => {
          if (typeof browser.onEvent === 'function') return browser.onEvent(handler, { sessionId });
          const listen = (event) => {
            try {
              const msg = JSON.parse(event.data);
              if (msg.sessionId === sessionId && msg.method)
                Promise.resolve(handler(msg.method, msg.params || {})).catch(() => {});
            } catch {}
          };
          browser.socket.addEventListener('message', listen);
          return () => browser.socket.removeEventListener('message', listen);
        },
        close,
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function exportSessionFromConnection(connection, origin) {
  const { cookies } = await connection.call('Network.getCookies', {
    urls: [`${origin}/`, `${origin}/api/user/self`, `${origin}/api/user/checkin`],
  });
  const { userAgent } = await (connection.browserCall
    ? connection.browserCall('Browser.getVersion')
    : connection.call('Browser.getVersion'));
  return { cookies, userAgent: normalUserAgent(userAgent), siteUrl: origin };
}

module.exports = { CdpConnection, createHiddenTarget, exportSessionFromConnection };
