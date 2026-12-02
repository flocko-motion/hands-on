# Hands-on

Share a browser tab with a local agent, with **scoped access**: the agent reads your tab, may open a short list of pages you allow in a tab of its own, and fills visible forms with you on pages you allow. It can never click, submit or move your tab. Built for Dia; works in any Chromium browser (Chrome 116+).

```
extension (in Dia) --ws://127.0.0.1:7777/ext--> daemon <--http://127.0.0.1:7777/v1/...-- agent
```

You click the hand icon and share the current tab. The icon shows each tab's state: an orange stop hand when the tab is not shared, a green touching hand when it is. The daemon issues a random token for that share, and you hand the token to an agent. The agent's requests go through the daemon to the extension, which checks and carries them out. When you click **Disconnect**, the token stops working and the agent tab closes.

## Run it

1. Install the daemon and the skill:
   ```sh
   make install
   ```
   This installs the daemon to `~/.local/share/hands-on/daemon` as a login service (launchd: starts at login, restarts if it crashes), and the `/handson` skill to `~/.claude/skills/handson` for every project. Rerun it after pulling changes. `make status` checks the daemon, `make logs` follows its log, `make uninstall` removes both.
2. Load the extension in Dia: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder.
3. Optional, recommended: copy the extension ID from `chrome://extensions` and run `make install EXT_ID=<id>`. Then no other extension can pose as the plugin.

For development, run the daemon by hand instead: `cd daemon && npm install && npm start` (stop the service first: `make uninstall`, or it holds the port).

## Your allowlists

`extension/config.js` holds two lists of full URLs with `*` wildcards in the path. It is yours and git-ignored: `make install` creates it from `extension/config.example.js` if it's missing. Edit it, then reload the extension. When you share, the extension asks for access to the listed sites once.

- `NAVIGATION_ALLOWLIST`: pages the agent may open in its agent tab.
- `FILL_ALLOWLIST`: pages where the agent may fill the visible form fields.

## Filling forms together

You open the form, for example Jira's **Create** dialog or a field you click into. The agent lists the visible fields (`GET /v1/form`) and fills them (`POST /v1/fill`). You watch the values appear, and each filled field flashes green. The agent only sets values: it never clicks, presses Enter or submits, so saving stays your move. Two limits:

- Pickers (assignee, issue type, sprint, …) need a click, so the agent tells you what to pick.
- Where a page saves as you type (Jira's inline fields on a ticket), a fill saves too.

## The two tabs of a share

- **Shared tab**: yours. The agent reads it. It stays in scope while on the site you shared; navigating it elsewhere ends the share.
- **Agent tab**: opened in the background by the agent's first `navigate`, next to your tab, marked with the green hand and an `AI` badge. Only the agent moves it, and only to allowlisted URLs. If it lands anywhere else (a login redirect, say), it is closed.

## API

```sh
TOKEN=...
H="Authorization: Bearer $TOKEN"
curl -s -H "$H" http://127.0.0.1:7777/v1/tab                        # { url, title }
curl -s -H "$H" http://127.0.0.1:7777/v1/tab/text                   # { url, title, text }
curl -s -H "$H" http://127.0.0.1:7777/v1/tab/html                   # { url, title, html }
curl -s -H "$H" http://127.0.0.1:7777/v1/tab/screenshot -o tab.png  # PNG of the viewport
curl -s -H "$H" -X POST -d '{"url":"https://…"}' http://127.0.0.1:7777/v1/navigate  # move the agent tab
curl -s -H "$H" -X POST http://127.0.0.1:7777/v1/back               # agent tab back one page
curl -s -H "$H" http://127.0.0.1:7777/v1/form                       # visible form fields
curl -s -H "$H" -X POST -d '{"fields":[{"id":"3","value":"…"}]}' http://127.0.0.1:7777/v1/fill  # set fields
curl -s -H "$H" "http://127.0.0.1:7777/v1/tab/text?tab=agent"       # any of these, on the agent tab
```

A screenshot is taken only while the tab is in front of its window. Otherwise the daemon answers `409` and asks you to bring the tab to the front. Browsers can only capture what a window currently shows, so this rule is what keeps a screenshot from ever showing a different tab.

Agents use the `/handson` skill (installed globally by `make install`): `/handson <token> [task]`.

## How a share ends

- You click **Disconnect** in the popup.
- Your tab closes, or navigates to a different site (same-site navigation keeps the share).
- The extension loses its connection to the daemon, or the daemon stops. Every token is revoked; share again for a new one.

## Security model

- **Scoped, not full access.** The extension is the policy point. It only runs commands on its list (`info`, `text`, `html`, `screenshot`, `form`, `fill`, plus `navigate` and `back` for the agent tab), only within a share, and only while each tab is in scope. Screenshots additionally need the tab in front, checked before and after capture. Form commands additionally need the page on `FILL_ALLOWLIST`, and `fill` only sets values: no clicks, keys or submits.
- **The allowlists are yours.** They live in the extension's code; neither the daemon nor the agent can change them.
- **One token per share**, 192 bits from a secure random source, held in memory only.
- **The daemon listens on 127.0.0.1 only.** It refuses WebSocket connections whose `Origin` is not a `chrome-extension://` (or the pinned `EXT_ID`), refuses HTTP requests that carry an `Origin` header (that is, requests from web pages), and checks the `Host` header against DNS rebinding.
- **Page content is untrusted input** to whatever agent reads it.

## License

Public domain ([Unlicense](LICENSE)): do anything you like with it.
