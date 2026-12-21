// Talks to the app over a named pipe (Windows) or a Unix socket (macOS).
// One JSON object per line. Requests: {id, method, params}. Replies: {id, ok, result|error}.
// Pushed events: {event, data}.
'use strict';

const net = require('node:net');
const fs = require('node:fs');

const MAX_LINE = 64 * 1024;

function endpoint(platform = process.platform) {
  return platform === 'win32' ? '\\\\.\\pipe\\portlock' : '/var/run/portlock.sock';
}

const METHODS = {
  status: (core) => core.status(),
  events: (core, p) => core.events(Math.min(5000, Math.max(1, Number(p?.limit) || 500))),
  exportCsv: (core) => core.exportCsv(),
  setup: (core, p) => core.setup(p?.password),
  verify: (core, p) => core.verify(p?.password),
  changePassword: (core, p) => core.changePassword(p?.auth, p?.newPassword),
  unlockDevice: (core, p) => core.unlockDevice(p?.auth, p?.id, p?.options || {}),
  lockDevice: (core, p) => core.lockDevice(p?.id),
  setChannels: (core, p) => core.setChannels(p?.auth, p?.channels),
  setSchedule: (core, p) => core.setSchedule(p?.auth, p?.schedule),
  setUnlockMinutes: (core, p) => core.setUnlockMinutes(p?.auth, p?.minutes),
  trust: (core, p) => core.trust(p?.auth, p?.id, p?.options || {}),
  untrust: (core, p) => core.untrust(p?.auth, p?.id),
  pause: (core, p) => core.pauseProtection(p?.auth, p?.minutes),
  resume: (core) => core.resumeProtection(),
  refresh: async (core) => {
    await core.refreshDevices();
    await core.enforce(true);
    return core.status();
  },
  // Lets the uninstaller and the app check the password without changing anything.
  check: (core, p) => core.verify(p?.password),
};

function serve(core, { path = endpoint(), onReady, identity = null } = {}) {
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', async (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE) {
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        const reply = await handle(core, req, identity);
        if (!socket.destroyed) socket.write(JSON.stringify(reply) + '\n');
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => clients.delete(socket));
  });

  const off = core.onEvent((event, data) => {
    const line = JSON.stringify({ event, data }) + '\n';
    for (const c of clients) if (!c.destroyed) c.write(line);
  });

  if (process.platform !== 'win32') {
    try {
      fs.unlinkSync(path);
    } catch {
      /* no stale socket */
    }
  }
  server.listen({ path, readableAll: true, writableAll: true }, () => {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(path, 0o666);
      } catch {
        /* readableAll/writableAll already did it */
      }
    }
    onReady?.();
  });
  server.on('error', (err) => core.log.add('enforce.error', { error: 'IPC: ' + err.message }));

  return {
    server,
    close() {
      off();
      for (const c of clients) c.destroy();
      server.close();
    },
  };
}

async function handle(core, req, identity = null) {
  const id = req?.id ?? null;
  // "hello" proves who is answering: the service signs the caller's random challenge.
  if (req?.method === 'hello') {
    try {
      if (!identity) return { id, ok: true, result: { signature: null } };
      return { id, ok: true, result: identity.sign(req.params?.nonce) };
    } catch (err) {
      return { id, ok: false, error: String(err?.message || err) };
    }
  }
  const fn = METHODS[req?.method];
  if (!fn) return { id, ok: false, error: 'Unknown request' };
  try {
    const result = await fn(core, req.params || {});
    return { id, ok: true, result };
  } catch (err) {
    return { id, ok: false, error: String(err?.message || err), code: err?.code, retryIn: err?.retryIn };
  }
}

// Client side, used by the Electron app.
function connect(path = endpoint()) {
  const socket = net.createConnection(path);
  socket.setEncoding('utf8');
  const pending = new Map();
  const eventHandlers = new Set();
  let seq = 0;
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event) {
        for (const fn of eventHandlers) fn(msg.event, msg.data);
      } else if (pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) resolve(msg.result);
        else reject(Object.assign(new Error(msg.error), { code: msg.code, retryIn: msg.retryIn }));
      }
    }
  });
  const fail = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('Portlock service is not running')));
  return {
    socket,
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (socket.destroyed) return reject(new Error('Portlock service is not running'));
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
    onEvent(fn) {
      eventHandlers.add(fn);
      return () => eventHandlers.delete(fn);
    },
    close() {
      socket.destroy();
    },
  };
}

module.exports = { serve, connect, endpoint, handle, METHODS };
