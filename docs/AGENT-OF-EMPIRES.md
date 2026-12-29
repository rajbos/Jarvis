# Agent of Empires sessions

Jarvis can list the sessions of [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
(aoe) in **Active agent sessions**, link them to their pull requests, and send a prompt to an idle one.
aoe can run on another machine.

## Set up

1. Open **Setup → Agent of Empires**. While nothing is set up, **Agent Sessions** also has a link to it.
2. Enter the address and the API token. Or paste the whole settings snippet
   (`"agentOfEmpires": { "url": "…", "token": "…" }`) into any field: it fills them all.
3. **Test connection** tries them without saving. **Save** stores them and refreshes the sessions; no restart is
   needed. You can save while the machine is off.

The address must be `https`, or `http` to this machine or a private address (for example over a VPN).
Otherwise the token would be readable on the way.

The card shows how it is going:

| State | Meaning |
|-------|---------|
| Not set up | No address yet |
| Connected | The API answered, with this number of sessions. Those with a merged PR are counted separately: **Agent Sessions** hides them |
| Not reachable | The machine is off or the VPN is down. Nothing is wrong with the settings |
| Token refused | The API answered, but does not accept the token |
| Token missing | There is an address, but no readable token |
| Address not allowed | The address in `config.json` breaks the rule above |
| Error | The API gave an answer Jarvis cannot use |

The token is stored encrypted in `aoe-token.bin` and never shown again. Leave the field empty to keep it.
For another server (scheme, host or port) you have to enter the token again, so that it is never sent to a
machine it was not meant for.

**Disconnect** removes the address, the token and the remembered sessions.

### With config.json instead

Add this to `%APPDATA%\Jarvis\config.json`:

```json
{
  "agentOfEmpires": {
    "url": "http://10.0.0.4:8090",
    "token": "<API token>"
  }
}
```

The token does not stay in `config.json`: on the next sweep Jarvis encrypts it into `aoe-token.bin` in the
same folder and removes it here. Add `token` again to replace it; remove `url` to turn this source off.

## Start the machine from Jarvis

When the machine is an Azure VM or sits behind a Windows VPN, Jarvis can bring it back. Enter one or both on
the card, or as `vm` and `vpn` in the settings snippet or `config.json`:

| Field | `config.json` | Value |
|-------|---------------|-------|
| Azure VM | `vm` | Its resource ID: `/subscriptions/…/resourceGroups/…/providers/Microsoft.Compute/virtualMachines/…` |
| VPN connection | `vpn` | The name of the connection in Windows |

While the API does not answer, the card and **Agent Sessions** then have a **Start VM** button (**Connect VPN**
without a VM). It starts the VM, connects the VPN and waits until the API answers. This only happens on a
click, because a running VM costs money. Jarvis does not turn the VM off again.

- **Azure:** Jarvis asks the Azure CLI for a short-lived token and calls the Azure REST API with it. It stores
  no Azure credentials. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and run
  `az login` once, with an account that may start the VM.
- **VPN:** Jarvis dials with Windows' `rasdial.exe`. The connection must work without a password prompt, for
  example with a certificate or saved credentials.

## The API

aoe's own API reports neither the repository nor the branch, so Jarvis expects a small service next to it.
Every call needs `Authorization: Bearer <token>`.

`GET /sessions`:

```json
{
  "version": 1,
  "sessions": [{
    "id": "0123456789abcdef",
    "title": "Fix brakes",
    "agent": "claude",
    "status": "idle",
    "path": "/home/dev/code/widget",
    "repository": "example-org/widget",
    "branch": "fix/brakes",
    "pullRequest": { "repository": "example-org/widget", "number": 7 },
    "createdAt": "2026-03-01T10:00:00+00:00",
    "updatedAt": "2026-03-01T11:00:00+00:00",
    "url": "https://aoe.example.com/sessions/0123456789abcdef"
  }]
}
```

- `status` is aoe's own status in lower case: `running`, `waiting`, `idle`, `stopped`, `error`, …
- `repository`, `branch` and `pullRequest` may be `null`.
- `url` is optional (`http` or `https`). When present, the row gets an **Open in aoe** button that opens it in the browser.

`POST /sessions/<id>/message` with `{ "message": "…" }` answers `{ "sent": true }`, or an error status with
`{ "error": "<code>" }`. The service must refuse an agent that is working (`busy`) or that has an open
question (`needs_answer`), because the text could answer that question.

## When the machine is off

Jarvis keeps the last known sessions and shows them as *Not connected*. Their pull requests are still
checked, because that comes from GitHub. The prompt buttons are hidden until the machine answers again.
