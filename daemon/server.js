// Hands-on daemon: bridges agents (HTTP) to shared browser tabs (WebSocket to the extension).
//
//   extension --ws://127.0.0.1:PORT/ext--> daemon <--http://127.0.0.1:PORT/v1/tab-- agent
//
// The extension asks for a token per shared tab. An agent presents that token as a
// bearer token; the daemon forwards the request to the extension, which does the read.
// The extension is the policy point: it only answers commands it allows, for tabs the
// user shared.

import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 7777);
// Optional: pin the extension ID so no other extension can pose as the plugin.
const EXT_ID = process.env.EXT_ID;
const READ_TIMEOUT_MS = 20_000; // navigation waits up to 15s for the page to load

/** token -> { ws, tabId } */
const shares = new Map();
/** request id -> { ws, resolve, reject, timer } */
const pending = new Map();

const shortToken = (t) => `${t.slice(0, 4)}…`;

function hostAllowed(req) {
  // Blocks DNS-rebinding: a page on evil.example resolving to 127.0.0.1 sends Host: evil.example.
  const host = (req.headers.host ?? '').toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function extensionOriginAllowed(origin) {
  // Any web page can open a WebSocket to localhost, so the Origin check is essential.
  if (!origin?.startsWith('chrome-extension://')) return false;
  return !EXT_ID || origin === `chrome-extension://${EXT_ID}`;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function askExtension(share, command, target, args) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('timed out waiting for the browser'));
    }, READ_TIMEOUT_MS);
    pending.set(id, { ws: share.ws, resolve, reject, timer });
    share.ws.send(JSON.stringify({ type: 'command', id, tabId: share.tabId, command, target, args }));
  });
}

async function readJsonBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) throw Object.assign(new Error('body too large'), { status: 413 });
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw Object.assign(new Error('body is not valid JSON'), { status: 400 });
  }
}

// --- Agent side: HTTP ---------------------------------------------------------

// Reads, form and fill take ?tab=agent to act on the agent tab instead of the shared tab.
const ROUTES = {
  'GET /v1/tab': 'info', // { url, title }
  'GET /v1/tab/text': 'text', // { url, title, text }
  'GET /v1/tab/html': 'html', // { url, title, html }
  'GET /v1/tab/screenshot': 'screenshot', // image/png of the viewport; 409 unless the tab is in front
  'POST /v1/navigate': 'navigate', // body { url }: open url in the agent tab; allowlist only
  'POST /v1/back': 'back', // agent tab goes back one page
  'GET /v1/form': 'form', // visible form fields { id, label, kind, value }; FILL_ALLOWLIST pages only
  'POST /v1/fill': 'fill', // body { fields: [{ id, value }] }: set those fields; never clicks or submits
};

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req)) return sendJson(res, 421, { error: 'bad Host header' });
  // Agents (curl, scripts) send no Origin; browsers always do. Keep web pages out.
  if (req.headers.origin) return sendJson(res, 403, { error: 'browser requests are not allowed' });

  const { pathname, searchParams } = new URL(req.url, `http://${req.headers.host}`);
  const command = ROUTES[`${req.method} ${pathname}`];
  if (!command) return sendJson(res, 404, { error: 'not found', routes: Object.keys(ROUTES) });

  const target = searchParams.get('tab') ?? 'shared';
  if (target !== 'shared' && target !== 'agent') return sendJson(res, 400, { error: 'tab must be shared or agent' });

  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const share = shares.get(token);
  if (!share) return sendJson(res, 401, { error: 'unknown or revoked token' });

  try {
    const args = req.method === 'POST' ? await readJsonBody(req) : {};
    const data = await askExtension(share, command, target, args);
    if (command === 'screenshot') {
      res.writeHead(200, { 'content-type': 'image/png', 'x-tab-url': encodeURI(data.url) });
      return res.end(Buffer.from(data.png, 'base64'));
    }
    sendJson(res, 200, data);
  } catch (err) {
    sendJson(res, err.status ?? 502, { error: err.message });
  }
});

// --- Extension side: WebSocket ------------------------------------------------

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname !== '/ext' || !hostAllowed(req) || !extensionOriginAllowed(req.headers.origin)) {
    console.warn(`rejected ws upgrade: path=${pathname} origin=${req.headers.origin ?? '-'}`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function revoke(predicate) {
  for (const [token, share] of shares) {
    if (predicate(share)) {
      shares.delete(token);
      console.log(`unshared tab ${share.tabId} (${shortToken(token)})`);
    }
  }
}

wss.on('connection', (ws, req) => {
  console.log(`extension connected: ${req.headers.origin}`);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'ping':
        ws.send('{"type":"pong"}');
        break;

      case 'share': {
        revoke((s) => s.ws === ws && s.tabId === msg.tabId); // one token per tab
        const token = crypto.randomBytes(24).toString('base64url');
        shares.set(token, { ws, tabId: msg.tabId });
        ws.send(JSON.stringify({ type: 'shared', tabId: msg.tabId, token }));
        console.log(`shared tab ${msg.tabId} (${shortToken(token)})`);
        break;
      }

      case 'unshare':
        revoke((s) => s.ws === ws && s.tabId === msg.tabId);
        break;

      case 'result': {
        const p = pending.get(msg.id);
        if (!p || p.ws !== ws) break;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(Object.assign(new Error(msg.error ?? 'browser error'), { status: msg.status }));
        break;
      }
    }
  });

  ws.on('close', () => {
    console.log('extension disconnected; revoking its tokens');
    revoke((s) => s.ws === ws);
    for (const [id, p] of pending) {
      if (p.ws !== ws) continue;
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error('browser disconnected'));
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`hands-on daemon listening on http://${HOST}:${PORT}`);
  if (!EXT_ID) console.log('note: EXT_ID not set, accepting any chrome-extension:// origin');
});
