import { allowlistOrigins, fillable, patterns } from './allowlist.js';

const $ = (id) => document.getElementById(id);
const isWeb = (url) => /^https?:/.test(url ?? '');

// The tab the popup was opened on: the active tab of the popup's own window. Dia can report
// another window (e.g. chrome://extensions) as "last focused", so that is only a fallback.
async function findTab() {
  const own = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (isWeb(own?.url)) return own;
  const focused = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  return isWeb(focused?.url) ? focused : own;
}
const tab = await findTab();

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function showError(message) {
  $('error').textContent = message ?? '';
}

async function call(type, tabId) {
  showError();
  const res = await chrome.runtime.sendMessage({ type, tabId });
  if (!res?.ok) showError(res?.error ?? 'Something went wrong');
}

async function onShare(target) {
  showError();
  const origins = [`${new URL(target.url).origin}/*`, ...allowlistOrigins()];
  // Must run straight from the click (user gesture). Asks only for sites not granted before.
  const granted = await chrome.permissions.request({ origins });
  if (!granted) return showError(`Access to ${origins.join(', ')} was not granted.`);
  await call('share', target.id);
}

function allowlistDetails() {
  const details = el('details', {}, el('summary', { className: 'muted', textContent: 'What the agent may do (config.js)' }));
  for (const [heading, list] of [
    ['Open in its agent tab', patterns],
    ['Fill visible forms on', fillable.patterns],
  ]) {
    const ul = el('ul');
    for (const p of list) ul.append(el('li', {}, el('span', { textContent: p, title: p })));
    if (!list.length) ul.append(el('li', {}, el('span', { textContent: 'nothing' })));
    details.append(el('div', { className: 'muted', textContent: heading }), ul);
  }
  return details;
}

async function render() {
  const { shares = {} } = await chrome.storage.session.get('shares');
  const mine = shares[tab?.id];

  const current = $('current');
  current.replaceChildren(el('div', { className: 'title', textContent: tab?.title || tab?.url || '(no tab info)' }));

  if (mine) {
    const input = el('input', { value: mine.token, readOnly: true });
    const copy = el('button', { textContent: 'Copy' });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(mine.token);
      copy.textContent = 'Copied';
    };
    const stop = el('button', { className: 'primary', textContent: 'Disconnect' });
    stop.onclick = () => call('unshare', tab.id);
    const agent = mine.agentTabId ? await chrome.tabs.get(mine.agentTabId).catch(() => null) : null;
    current.append(
      el('div', { className: 'muted', textContent: `Shared ·  · read; fill on allowlisted pages` }),
      el('div', { className: 'token' }, input, copy),
      el('div', { className: 'muted', textContent: agent ? `Agent tab: ${agent.title || agent.url}` : 'No agent tab open' }),
      allowlistDetails(),
      stop,
    );
  } else if (isWeb(tab?.url)) {
    const btn = el('button', { className: 'primary', textContent: 'Share this tab' });
    btn.onclick = () => onShare(tab);
    current.append(el('div', { className: 'muted', textContent: 'Not shared' }), btn);
  } else {
    // Say what the extension actually sees, so a wrong tab or a missing permission is obvious.
    const seen = tab ? `tab #${tab.id}: ${tab.url || 'address not visible to the extension'}` : 'no active tab found';
    current.append(el('div', { className: 'muted', textContent: `Only http(s) pages can be shared (${seen}).` }));
    // Safety net: offer the web tab in front of each window, so a confused lookup never blocks sharing.
    const candidates = (await chrome.tabs.query({ active: true })).filter((t) => isWeb(t.url) && !shares[t.id]);
    if (candidates.length) {
      const list = el('ul');
      for (const t of candidates) {
        const btn = el('button', { textContent: 'Share' });
        btn.onclick = () => onShare(t);
        list.append(el('li', {}, el('span', { textContent: t.title || t.url, title: t.url }), btn));
      }
      current.append(el('div', { className: 'muted', textContent: 'Share one of these instead:' }), list);
    }
  }

  const others = Object.entries(shares).filter(([id]) => Number(id) !== tab?.id);
  $('others').replaceChildren();
  if (others.length) {
    const list = el('ul');
    for (const [id, s] of others) {
      const stop = el('button', { textContent: 'Disconnect' });
      stop.onclick = () => call('unshare', Number(id));
      list.append(el('li', {}, el('span', { textContent: s.title || s.url, title: s.url }), stop));
    }
    $('others').append(el('hr'), el('div', { className: 'muted', textContent: 'Other shared tabs' }), list);
  }
}

chrome.storage.session.onChanged.addListener(render);
render();
