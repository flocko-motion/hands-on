// Service worker: holds the WebSocket to the daemon while at least one tab is shared,
// and answers the daemon's commands within each share's scope.
//
// A share has two tabs:
//   - the shared tab: yours. Never moved by the agent; it reads, and fills forms on FILL_ALLOWLIST pages. In scope while on the shared site.
//   - the agent tab: opened by the agent's first `navigate`, moved only by it. In scope while
//     on a page your allowlist (config.js) permits; closed as soon as it leaves.

import { fillable, isAllowed } from './allowlist.js';

const DAEMON_URL = 'ws://127.0.0.1:7777/ext';
const KEEPALIVE_MS = 20_000; // MV3 workers idle out after ~30s; socket traffic keeps them alive.
const LOAD_TIMEOUT_MS = 15_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Commands the daemon may ask for. Hands-on is scoped access: anything not listed is refused.
// Read commands run against a tab already checked to be in scope.
const READS = {
  info: inPage(() => ({ url: location.href, title: document.title })),
  text: inPage(() => ({ url: location.href, title: document.title, text: document.body?.innerText ?? '' })),
  html: inPage(() => ({ url: location.href, title: document.title, html: document.documentElement.outerHTML })),
  screenshot: captureIfInFront,
};
// Commands that move the agent tab. They never touch the shared tab.
const MOVES = { navigate, back };
// Commands for the visible form fields of a tab on FILL_ALLOWLIST (config.js).
const FILLS = { form: inPage(listFormFields), fill: fillFormFields };

let ws = null;
let connecting = null;
let keepalive = null;
const tokenWaiters = new Map(); // tabId -> resolve(token)

// If the worker (re)starts, any previous socket is gone and the daemon revoked its tokens.
chrome.storage.session.set({ shares: {} });

// --- Shares in session storage --------------------------------------------------

async function getShares() {
  return (await chrome.storage.session.get('shares')).shares ?? {};
}

async function setShares(shares) {
  await chrome.storage.session.set({ shares });
}

async function updateShare(tabId, patch) {
  const shares = await getShares();
  if (!shares[tabId]) return;
  shares[tabId] = { ...shares[tabId], ...patch };
  await setShares(shares);
}

async function shareOfAgentTab(agentTabId) {
  const entry = Object.entries(await getShares()).find(([, s]) => s.agentTabId === agentTabId);
  return entry && { tabId: Number(entry[0]), share: entry[1] };
}

const onSharedSite = (share) => (url) => !!url && new URL(url).origin === share.origin;

// --- Toolbar icon per tab: orange stop hand = not shared, green touching hand = shared --------

const TAB_STATES = {
  off: { icon: 'hand-off', badge: '', title: 'Not shared · click to share this tab' },
  shared: { icon: 'hand-on', badge: '', title: 'Shared with an agent (read; fill on allowlisted pages)' },
  agent: { icon: 'hand-on', badge: 'AI', title: "Agent tab · moved by the agent, within your allowlist" },
};

function markTab(tabId, state) {
  const { icon, badge, title } = TAB_STATES[state];
  return Promise.all([
    chrome.action.setIcon({ tabId, path: { 16: `icons/${icon}-16.png`, 32: `icons/${icon}-32.png` } }),
    chrome.action.setBadgeText({ tabId, text: badge }),
    chrome.action.setTitle({ tabId, title }),
  ]).catch(() => {}); // the tab may be gone
}

// --- Daemon connection ------------------------------------------------------------

function connect() {
  if (ws?.readyState === WebSocket.OPEN) return Promise.resolve(ws);
  if (connecting) return connecting;

  const attempt = new Promise((resolve, reject) => {
    const sock = new WebSocket(DAEMON_URL);
    sock.onopen = () => {
      ws = sock;
      connecting = null;
      keepalive = setInterval(() => sock.send('{"type":"ping"}'), KEEPALIVE_MS);
      resolve(sock);
    };
    sock.onmessage = (e) => onDaemonMessage(JSON.parse(e.data));
    sock.onclose = async () => {
      if (ws === sock) {
        ws = null;
        clearInterval(keepalive);
        // The daemon revoked every token of this connection: end every share.
        for (const tabId of Object.keys(await getShares())) await unshare(Number(tabId));
      }
      if (connecting === attempt) {
        connecting = null;
        reject(new Error('Daemon not reachable on 127.0.0.1:7777. Is it running?'));
      }
    };
  });
  connecting = attempt;
  return attempt;
}

async function onDaemonMessage(msg) {
  if (msg.type === 'shared') {
    tokenWaiters.get(msg.tabId)?.(msg.token);
    return;
  }
  if (msg.type !== 'command') return;

  try {
    const data = await runCommand(msg);
    ws?.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, data }));
  } catch (err) {
    ws?.send(JSON.stringify({ type: 'result', id: msg.id, ok: false, error: err.message, status: err.status }));
  }
}

// --- Commands -----------------------------------------------------------------------

async function runCommand({ tabId, command, target = 'shared', args = {} }) {
  const share = (await getShares())[tabId];
  if (!share) throw httpError(401, 'tab is not shared');

  if (MOVES[command]) return MOVES[command](tabId, share, args);

  const read = READS[command];
  const fill = FILLS[command];
  if (!read && !fill) throw httpError(400, `command not allowed: ${command}`);

  let tab;
  let inScope;
  if (target === 'agent') {
    tab = await agentTab(tabId, share);
    inScope = isAllowed;
  } else {
    tab = await chrome.tabs.get(tabId);
    inScope = onSharedSite(share);
    if (!inScope(tab.url)) {
      await unshare(tabId);
      throw httpError(409, 'tab left the shared site; share ended');
    }
  }

  if (read) return read(tab, inScope);
  if (!fillable.test(tab.url)) throw httpError(403, `filling not allowed: ${tab.url} is not on FILL_ALLOWLIST`);
  return fill(tab, args);
}

/** The share's agent tab, checked to be on the allowlist; closed if it is not. */
async function agentTab(tabId, share) {
  const tab = share.agentTabId && (await chrome.tabs.get(share.agentTabId).catch(() => null));
  if (!tab) {
    await updateShare(tabId, { agentTabId: null });
    throw httpError(404, 'no agent tab: navigate to an allowlisted URL first');
  }
  if (!isAllowed(tab.url)) {
    await closeAgentTab(tabId);
    throw httpError(409, 'agent tab left the allowlist and was closed');
  }
  return tab;
}

async function navigate(tabId, share, { url }) {
  if (typeof url !== 'string' || !isAllowed(url)) {
    throw httpError(403, `navigation not allowed: ${url} is not on the allowlist`);
  }

  let tab = share.agentTabId && (await chrome.tabs.get(share.agentTabId).catch(() => null));
  if (tab) {
    const load = untilLoaded(tab.id);
    await chrome.tabs.update(tab.id, { url });
    await load.promise;
  } else {
    const shared = await chrome.tabs.get(tabId);
    tab = await chrome.tabs.create({ url, active: false, windowId: shared.windowId, index: shared.index + 1 });
    await updateShare(tabId, { agentTabId: tab.id });
    const load = untilLoaded(tab.id);
    if ((await chrome.tabs.get(tab.id)).status === 'complete') load.done();
    await load.promise;
  }
  return settledAgentTab(tabId);
}

async function back(tabId, share) {
  const tab = await agentTab(tabId, share);
  const load = untilLoaded(tab.id);
  try {
    await chrome.tabs.goBack(tab.id);
  } catch {
    load.done();
    throw httpError(409, 'agent tab has no page to go back to');
  }
  await load.promise;
  return settledAgentTab(tabId);
}

/** After a move: report where the agent tab landed, or close it if a redirect left the allowlist. */
async function settledAgentTab(tabId) {
  const share = (await getShares())[tabId];
  const tab = share?.agentTabId && (await chrome.tabs.get(share.agentTabId).catch(() => null));
  if (!tab || !isAllowed(tab.url)) {
    if (tab) await closeAgentTab(tabId);
    throw httpError(409, 'agent tab left the allowlist (e.g. a login redirect) and was closed');
  }
  markTab(tab.id, 'agent');
  return { url: tab.url, title: tab.title };
}

// --- Form filling -----------------------------------------------------------------------
//
// The agent sees and sets the visible form fields, the way a person typing would: values
// appear in the page, each filled field flashes green. Nothing here clicks, presses keys
// or submits, so whatever saves or sends the form stays the user's move.
// Both functions run inside the page (executeScript), so they must be self-contained.

/** Lists visible, editable fields and tags each with data-handson="<id>" for fill. */
function listFormFields() {
  const SKIP = ['hidden', 'submit', 'button', 'reset', 'image', 'file', 'password', 'checkbox', 'radio'];
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const text = (el) => el?.innerText?.trim().replace(/\s+/g, ' ') ?? '';
  const labelOf = (el) => {
    const byIds = el.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => text(document.getElementById(id)));
    return (
      byIds?.filter(Boolean).join(' ') ||
      el.getAttribute('aria-label') ||
      (el.id && text(document.querySelector(`label[for="${CSS.escape(el.id)}"]`))) ||
      text(el.closest('label')) ||
      el.getAttribute('placeholder') ||
      el.name ||
      ''
    );
  };
  const kindOf = (el) => {
    if (el.isContentEditable) return 'richtext';
    if (el.tagName === 'SELECT') return 'select';
    if (el.getAttribute('role') === 'combobox') return 'picker';
    return el.tagName === 'TEXTAREA' ? 'textarea' : el.type || 'text';
  };

  const root = document.documentElement;
  let seq = Number(root.dataset.handsonSeq ?? 0);
  const fields = [...document.querySelectorAll('input, textarea, select, [contenteditable="true"], [contenteditable=""]')]
    .filter((el) => visible(el) && !el.disabled && !el.readOnly && !SKIP.includes(el.type))
    .filter((el) => !el.parentElement?.closest('[contenteditable="true"], [contenteditable=""]')) // editor root only
    .map((el) => {
      el.dataset.handson ??= String(++seq);
      const kind = kindOf(el);
      return {
        id: el.dataset.handson,
        label: labelOf(el).slice(0, 120),
        kind,
        value: kind === 'richtext' ? text(el).slice(0, 4000) : el.value,
        ...(kind === 'select' && { options: [...el.options].slice(0, 100).map((o) => o.text) }),
      };
    });
  root.dataset.handsonSeq = String(seq);
  return { url: location.href, title: document.title, fields };
}

async function fillFormFields(tab, { fields }) {
  if (!Array.isArray(fields) || !fields.length || fields.some((f) => typeof f?.value !== 'string')) {
    throw httpError(400, 'body must be { "fields": [{ "id": "<id from /v1/form>", "value": "<text>" }, ...] }');
  }
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [fields],
    func: (fields) =>
      fields.map(({ id, value }) => {
        const el = document.querySelector(`[data-handson="${CSS.escape(String(id))}"]`);
        if (!el) return { id, ok: false, error: 'field not found: list the form again' };
        if (el.getAttribute('role') === 'combobox') {
          return { id, ok: false, error: 'pickers need a choice made by clicking: tell the user what to pick' };
        }

        el.scrollIntoView({ block: 'center' });
        el.focus();
        if (el.isContentEditable) {
          // Rich-text editors (Jira's included) take text through the editing pipeline.
          const range = document.createRange();
          range.selectNodeContents(el);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          document.execCommand('insertText', false, value);
        } else if (el.tagName === 'SELECT') {
          const option = [...el.options].find((o) => o.text === value || o.value === value);
          if (!option) return { id, ok: false, error: `no option "${value}"` };
          el.value = option.value;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          // The native setter, so frameworks like React register the change as typed input.
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }

        const { outline } = el.style;
        el.style.outline = '2px solid #1F9D5C';
        setTimeout(() => (el.style.outline = outline), 2000);
        return { id, ok: true };
      }),
  });
  return { url: tab.url, results: result };
}

/** Resolves when the tab finishes loading (or after a timeout). Start listening before navigating. */
function untilLoaded(tabId) {
  let done;
  const promise = new Promise((resolve) => {
    const onUpdated = (id, info) => id === tabId && info.status === 'complete' && done();
    const timer = setTimeout(() => done(), LOAD_TIMEOUT_MS);
    done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
  return { promise, done: () => done() };
}

/** A read command that runs `func` inside the tab's page and returns its result. */
function inPage(func) {
  return async (tab) => {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func });
    return result;
  };
}

/**
 * captureVisibleTab captures whatever a window shows, not a given tab. So capture only
 * while the tab is the window's active tab, check again afterwards, and discard the image
 * if anything changed in between. Never capture another tab.
 */
async function captureIfInFront(tab, inScope) {
  const notInFront = httpError(409, 'tab must be in front: bring it to the front of its window, then retry');
  if (!tab.active) throw notInFront;
  const win = await chrome.windows.get(tab.windowId);
  if (win.state === 'minimized') throw notInFront;

  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });

  const after = await chrome.tabs.get(tab.id);
  if (!after.active || after.windowId !== tab.windowId || !inScope(after.url)) {
    throw httpError(409, 'tab changed during capture; screenshot discarded');
  }
  return { url: after.url, title: after.title, png: dataUrl.slice(dataUrl.indexOf(',') + 1) };
}

// --- Share lifecycle ------------------------------------------------------------------

async function share(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const origin = new URL(tab.url).origin;
  const sock = await connect();

  const token = await new Promise((resolve, reject) => {
    tokenWaiters.set(tabId, resolve);
    sock.send(JSON.stringify({ type: 'share', tabId }));
    setTimeout(() => reject(new Error('daemon did not answer')), 5_000);
  }).finally(() => tokenWaiters.delete(tabId));

  const shares = await getShares();
  shares[tabId] = { token, origin, url: tab.url, title: tab.title, agentTabId: null };
  await setShares(shares);
  markTab(tabId, 'shared');
}

async function closeAgentTab(tabId) {
  const share = (await getShares())[tabId];
  if (!share?.agentTabId) return;
  await updateShare(tabId, { agentTabId: null });
  await chrome.tabs.remove(share.agentTabId).catch(() => {}); // may already be gone
}

async function unshare(tabId) {
  await closeAgentTab(tabId);
  const shares = await getShares();
  if (!shares[tabId]) return;
  delete shares[tabId];
  await setShares(shares);

  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'unshare', tabId }));
    if (Object.keys(shares).length === 0) ws.close(); // nothing shared: drop the tunnel
  }
  markTab(tabId, 'off');
}

// Keep every tab in scope: a shared tab that leaves its site ends the share; an agent tab
// that leaves the allowlist is closed. changeInfo.url also fires for single-page-app URL changes.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.status) return;
  const shares = await getShares();

  if (shares[tabId]) {
    if (!onSharedSite(shares[tabId])(tab.url)) await unshare(tabId);
    else markTab(tabId, 'shared'); // re-apply in case navigation reset the per-tab icon
    return;
  }

  const owner = await shareOfAgentTab(tabId);
  if (!owner) return;
  // While loading, tab.url can still be the previous page; judge the committed URL.
  if (tab.url && !isAllowed(tab.url) && changeInfo.status !== 'loading') await closeAgentTab(owner.tabId);
  else if (changeInfo.status === 'complete') markTab(tabId, 'agent');
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const owner = await shareOfAgentTab(tabId);
  if (owner) await updateShare(owner.tabId, { agentTabId: null });
  await unshare(tabId);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const action = { share, unshare }[msg.type];
  if (!action) return false;
  action(msg.tabId).then(
    () => sendResponse({ ok: true }),
    (err) => sendResponse({ ok: false, error: err.message }),
  );
  return true; // async response
});
