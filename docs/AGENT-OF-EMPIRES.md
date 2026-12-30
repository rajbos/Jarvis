# Agent of Empires sessions

Jarvis can list the sessions of [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
(aoe) in **Active agent sessions**, link them to their pull requests, send a prompt to an idle one, and start a new one.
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

- **Azure:** Jarvis asks the Azure CLI for a short-lived token and calls the Azure REST API with it. The token
  stays in memory until shortly before it expires; Jarvis writes no Azure credentials to disk. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and run
  `az login` once, with an account that may start the VM.
- **VPN:** Jarvis dials with Windows' `rasdial.exe`. The connection must work without a password prompt, for
  example with a certificate or saved credentials.

## Start a session

Jarvis can start a new session on the machine, in one of the repositories that are checked out there:

| From | Button |
|------|--------|
| An issue | **Start in aoe** at the notification of the issue |
| A failed workflow run | **Start in aoe** at a workflow that is still failing, for its newest failed run |
| Your own prompt | **New aoe session** in **Agent Sessions** |

**Start in aoe** is only there for repositories on github.com that the machine has. Jarvis remembers that list, so
the button is also there while the machine is off.

The button opens a dialog with the repository, an optional title and the prompt. You can change the title and the
prompt, and nothing starts until you choose **Start session**. When the machine is off, the dialog first offers
**Start VM**. Jarvis never starts a session on its own, on a schedule or through the MCP server.

Others write the titles of issues and the names of workflows. So the prompt only gets the link, the number and the title,
with the title marked as a quote. Jarvis does not copy the text of an issue or the logs of a run; the agent reads them
behind the link. What you see in the dialog is the complete prompt.

Starting can take up to two minutes. After that, **Open in aoe** opens the session, and it appears in **Agent
Sessions**. If the answer gets lost, Jarvis says that the session may have started: check that first. **Try again**
in the same dialog, without changes, never starts a second session.

## VM status and costs

With an Azure VM set up, the status bar at the bottom has a badge with its power state. It comes from Azure, not
from the machine, so it also works while the VM or the VPN is off. Jarvis reads it every 5 minutes, and every
15 seconds while it is changing.

| Badge | Meaning |
|-------|---------|
| VM running | Running |
| VM starting, VM stopping | Changing |
| VM off | Deallocated: Azure does not charge for compute. A disk or public IP can still cost money |
| VM stopped | Turned off from inside. It is not deallocated, so Azure still charges for it |
| VM – | The state could not be read; hover to see why |

Hover the badge for the costs of the last 7 days (UTC): per day and per resource in the **resource group** of the
VM, with a total per day, in the currency Azure returns. A dash means that Azure reported nothing for that day.
Days with a `*` can still go up, because
[Azure can take up to 72 hours](https://learn.microsoft.com/azure/cost-management-billing/costs/understand-cost-mgt-data)
to report costs. These are the amounts Azure reports, never an estimate by Jarvis.

- **Source:** the [Cost Management Query API](https://learn.microsoft.com/rest/api/cost-management/query/usage),
  with the same Azure CLI sign-in as above.
- **Permission:** Reader on the VM for the state, and
  [Cost Management Reader](https://learn.microsoft.com/azure/cost-management-billing/costs/assign-access-acm-data)
  on the resource group for the costs. Some agreements also have a setting that lets users see charges.
- **How often:** Jarvis asks for costs on hover, and then keeps them for 6 hours in memory. For the
  [costs per pull request](#what-a-pull-request-costs) it also asks by itself, under the same limit.
  [Azure limits these queries](https://learn.microsoft.com/azure/cost-management-billing/costs/manage-automation)
  and refreshes the data every 4 hours at most. After a failure Jarvis waits before it asks again, as long as
  Azure says when it is throttled. The flyout shows from when.

This part only reads. It never starts or stops the VM.

## What a session costs

When the API reports usage, the row of a session shows its model and what it cost so far, like the row of a local
Claude session. Hover it for the tokens, all models and the time of the calculation.

It is an **estimate at API list prices**, not a bill: a subscription has no bill per session. Sub-agents are
included. A session with a model without a known price shows its tokens instead. While the machine is off, the
last known usage stays.

## What a pull request costs

Next to the pull request of a session, a second amount shows what that pull request cost so far, for example
`PR ~$4.10 + EUR 1.23* VM`. Hover it for the amounts per day. There are two amounts, which are never added up:

- **Tokens:** the estimates of all sessions that worked on the pull request, in USD.
- **VM:** a share of what Azure reports for the resource group of the VM, in the currency of Azure. The costs of
  each UTC day are divided over all sessions used that day, in proportion to their estimated token cost. Sessions
  without a pull request take their share too. If no session was used that day, nobody gets the costs. For a session
  without a known price, its tokens count at the average price of the others that day.

A `*` means that the amount is not final or not complete; the hover text says why:

- Azure can take up to 72 hours to report costs.
- For some days no VM cost is known, for example because Jarvis did not run in the week after. Those days are not
  estimated. `VM ?` means that no day has a known cost.
- Some tokens have no known price.

Jarvis stores the usage and the VM costs per day in its database, so the total stays when a session is deleted.
It only knows what it has seen: sessions deleted before that are missing. When a session moves on to another pull
request, its earlier days stay with the previous one. **Disconnect** keeps these stored costs.

Jarvis asks Azure for the VM costs during the regular check of the sessions, but only when a session was used in
the last 7 days and those costs are not final yet. That is at most once every 6 hours, and at most once an hour
when it fails.

## The API

aoe's own API reports neither the repository nor the branch, so Jarvis expects a small service next to it.
Every call needs `Authorization: Bearer <token>`.

Whoever has the token can list the sessions and repositories, send a prompt to an idle session, and **start new
sessions** with any prompt in every repository on the machine. That runs an agent with the access that sessions have
there, and it costs money. So keep the token secret. It gives no access to the rest of aoe.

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
    "url": "https://aoe.example.com/sessions/0123456789abcdef",
    "usage": {
      "totalTokens": 1250000,
      "estimatedUsd": 1.85,
      "models": ["claude-sonnet-5.5"],
      "updatedAt": "2026-03-01T11:00:00Z",
      "days": [{ "date": "2026-03-01", "totalTokens": 1250000, "estimatedUsd": 1.85 }]
    }
  }]
}
```

- `status` is aoe's own status in lower case: `running`, `waiting`, `idle`, `stopped`, `error`, …
- `repository`, `branch` and `pullRequest` may be `null`.
- `url` is optional (`http` or `https`). When present, the row gets an **Open in aoe** button that opens it in the browser.
- `usage` is optional and may be `null`. The totals include sub-agents, `days` are UTC days, and `estimatedUsd` is
  `null` when there is no price for the model. The row shows the first of `models`. Jarvis ignores a `usage` it cannot
  read, but still lists the session.

`POST /sessions/<id>/message` with `{ "message": "…" }` answers `{ "sent": true }`, or an error status with
`{ "error": "<code>" }`. The service must refuse an agent that is working (`busy`) or that has an open
question (`needs_answer`), because the text could answer that question.

`GET /repositories` answers the repositories in which a session can start:

```json
{ "repositories": [{ "repository": "example-org/widget" }] }
```

An API that answers 404 is from before this call: Jarvis then says that the VM needs an update.

`POST /sessions` starts a session and answers 201 with `{ "id": "…", "url": "…" }`:

```json
{ "repository": "example-org/widget", "prompt": "Fix the brakes", "title": "Brakes" }
```

- `title` is optional, with at most 100 characters. `prompt` has at most 8000.
- Jarvis sends an `Idempotency-Key` header with a UUID per attempt. The same key with the same content must return
  the first session instead of starting another one.
- Jarvis waits 120 seconds for the answer.
- An error status comes with `{ "error": "<code>" }`. Nothing started with `unknown_repository`, `prompt_empty`,
  `prompt_too_long`, `too_many_sessions`, `aoe_unavailable`, `start_failed` (for example when the repository has hooks
  that nobody approved in the aoe dashboard), `unauthorized` or `invalid_json`. With `delivery_unknown`, `internal`, or
  no answer at all, the session may exist.

## When the machine is off

Jarvis keeps the last known sessions and shows them as *Not connected*. Their pull requests are still
checked, because that comes from GitHub. The prompt buttons are hidden until the machine answers again.

## In the MCP server

Agents that use the [Jarvis MCP server](MCP-SERVER.md) see these sessions and their pull requests in
`triage_active_sessions`, with `origin: "aoe"`. This is read-only: the tool cannot send a prompt, and it never marks
these sessions as eligible for follow-up. No tool can start a session. Only sessions with Claude or Copilot are included; `sources.aoe.omitted`
counts the others. The API address and token are not in this data.
