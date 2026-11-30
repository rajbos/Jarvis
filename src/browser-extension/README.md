# Jarvis Browser Companion — Browser Extension

This browser extension connects your local **Jarvis** desktop app to Edge or Chrome, enabling Jarvis to:

- Navigate to pages in your **live, authenticated** browser sessions (no headless browser needed)
- Interact with forms: fill inputs, click buttons, select options
- Scrape data from pages using CSS selectors
- List open tabs and capture screenshots
- Open a dedicated tab for a task and close it again when the task is done

## Architecture

```
┌──────────────────────┐  WebSocket (ws://127.0.0.1:35789)  ┌───────────────────┐
│  Jarvis Desktop App  │ ◄────────────────────────────────► │ Browser Extension │
│  (Electron / Node.js)│                                    │ (Edge / Chrome)   │
└──────────────────────┘                                    └───────────────────┘
                                                                     │
                                                          chrome.tabs / chrome.scripting
                                                                     │
                                                            ┌────────▼────────┐
                                                            │  Browser Tabs   │
                                                            │  (live sessions)│
                                                            └─────────────────┘
```

The Jarvis app runs a local WebSocket bridge server on `ws://127.0.0.1:35789`. The extension's service worker connects to this server and relays commands from Jarvis into the browser using the Chrome Extensions API.

## Commands (Jarvis → Extension)

Each command is a JSON message `{ id, type, tabId?, payload }`; the extension answers with `{ id, ok, data?, error? }`. Omitting `tabId` targets the active tab.

| Type | Payload | Returns |
|---|---|---|
| `navigate` | `{ url, newTab?, background? }` | `{ url, title, tabId, createdTab }` |
| `evaluate` | `{ instructions, testMode? }` | Step results |
| `extract` | `{ selector }` | Matching elements |
| `scroll-extract` | `{ selector, maxScrolls?, waitMs?, includeHref?, debug? }` | `{ items, debugLog?, hidden?, scrollable?, grewOnScroll? }` |
| `scrape-stats` | `{ waitMs? }` | Label → value map (pairs `<small>` labels with the preceding value and, since the 2026 Ruddr redesign, leaf label elements with the following value sibling) |
| `read-form-fields` | `{ selectors, waitMs? }` | Selector → value map |
| `fetch-ruddr-week-entries` | `{ workspace, date }` | The member's Ruddr time entries for the week containing `date` (id, date, minutes, note, status, project, client, work type), read from Ruddr's own API inside a ruddr.io tab so it uses the user's session |
| `ruddr-api-get` | `{ workspace, paths }` | Read-only GETs against Ruddr's API inside a ruddr.io tab (each path relative to `/api/www/workspaces/<id>/`, e.g. `projects?page=0&size=100`): `{ ok, status, responses: [{ status, body }] }`. Used for the project list, project details and budgets |
| `click` / `fill` | `{ selector }` / `{ selector, value }` | `{ ok }` |
| `screenshot` | — | Data URL |
| `list-tabs` | — | Open tabs |
| `get-page-content` | — | `{ title, url, text, html }` |
| `focus-window` | — | `{ ok, windowId }` |
| `close-tab` | `{ tabId? }` (or the command's `tabId`) | `{ closed, alreadyClosed? }` |

### Owned tabs

Long-running scrapes (the Ruddr project + group refresh, for example) shouldn't take over
whatever the user is reading. Passing `newTab: true` on the first `navigate` of a run opens a
dedicated tab; the response carries `createdTab: true` and its `tabId`. Jarvis reuses that
`tabId` for the rest of the run and sends `close-tab` for it when the run finishes.

Adding `background: true` opens that tab without switching to it, so neither the active tab
nor window focus changes. Chrome does not render hidden tabs, so `scroll-extract` dispatches
the scroll events itself there and reports `hidden`, `scrollable` and `grewOnScroll`; when a
background scrape looks stalled, Jarvis sends `focus-window` (which also activates the tab)
and scrapes again.

The extension remembers every tab it opens this way (ids kept in `chrome.storage.session`).
A later `newTab` navigate reuses one of them once no command has targeted it for three
minutes, instead of opening another, so a tab left open (for a Ruddr login, say) does not pile
up. The response then also carries `reusedTab: true`; the run still owns the tab and closes it
as usual. Tabs the user opened are never reused.

Jarvis only closes a tab it was told it created, so a run that reused an existing tab —
including one against an older extension build that ignores `newTab` — leaves the user's tab
open. A tab that is already gone when `close-tab` arrives answers `{ closed: false,
alreadyClosed: true }` rather than an error.

## Installation (Developer Mode)

1. Open Edge or Chrome and navigate to:
   - **Edge**: `edge://extensions`
   - **Chrome**: `chrome://extensions`
2. Enable **Developer mode** (toggle in the top-right corner)
3. Click **Load unpacked**
4. Select the `src/browser-extension` folder from the Jarvis source directory
5. The Jarvis icon will appear in your toolbar (the same arc-reactor mark as the desktop app)

Once the Jarvis desktop app is running, the badge on the extension icon will turn **green** to indicate an active connection.

## Permissions

| Permission | Reason |
|---|---|
| `tabs` | Read open tab URLs and titles; navigate to URLs |
| `activeTab` | Interact with the currently active tab |
| `scripting` | Inject functions into pages to click, fill, and extract data |
| `storage` | Persist extension preferences |
| `<all_urls>` | Allow scripting on any domain your skills need to visit |

## Security

- The WebSocket server only binds to `127.0.0.1` (loopback), so it is **not accessible** from other machines on your network.
- All commands originate from your local Jarvis app — no external service ever sends commands to the extension.
- The extension never sends your browsing data anywhere except back to your local Jarvis instance.
- The pairing token is never stored in plaintext on disk by the desktop app: Jarvis keeps it AES-256-GCM encrypted in `%APPDATA%\Jarvis\bridge-token.bin` (mode 0600, key protected by the OS credential store). `config.json` no longer contains it — a plaintext `bridge.token` from an older version is migrated automatically on first launch, keeping the same value so already-paired extensions stay paired.

## Skill Instructions Format

When defining a Browser Skill in Jarvis, the **Navigation Instructions** field accepts simple step commands (one per line):

```
# Lines starting with # are comments
click #search-input
fill #search-input quarterly report
click button[type=submit]
wait 1000
extract .result-row
```

Supported commands:

| Command | Example | Description |
|---|---|---|
| `click <selector>` | `click #submit-btn` | Click element matching CSS selector |
| `fill <selector> <value>` | `fill #name-input John Doe` | Set value of input/textarea |
| `select <selector> <value>` | `select #year 2024` | Set selected option in a `<select>` element |
| `submit <selector>` | `submit #login-form` | Submit a form element |
| `wait <ms>` | `wait 500` | Pause for N milliseconds (max 10,000) |

## Development

The extension uses Manifest V3 with a persistent service worker. The WebSocket connection is maintained with exponential back-off reconnection logic and a keep-alive alarm so the service worker isn't unloaded between uses.

## Testing

The extension scripts are plain JS and are linted with the rest of `src/` (`npm run lint`).
Unit tests live in `tests/unit/browser-extension.test.ts`. They evaluate `background.js`,
`content.js` and `popup.js` in a Node `vm` context with a hand-written `chrome`, `WebSocket`
and `document` mock, so no browser is needed. Extend the mocks in that file when you add a
`chrome.*` API call.
