# Agent of Empires sessions

Jarvis can list the sessions of [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
(aoe) in **Active agent sessions**, link them to their pull requests, and send a prompt to an idle one.
aoe can run on another machine.

## Set up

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

The URL must be `https`, or `http` to this machine or a private address (for example over a VPN).
Otherwise the token would be readable on the way.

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
    "updatedAt": "2026-03-01T11:00:00+00:00"
  }]
}
```

- `status` is aoe's own status in lower case: `running`, `waiting`, `idle`, `stopped`, `error`, …
- `repository`, `branch` and `pullRequest` may be `null`.

`POST /sessions/<id>/message` with `{ "message": "…" }` answers `{ "sent": true }`, or an error status with
`{ "error": "<code>" }`. The service must refuse an agent that is working (`busy`) or that has an open
question (`needs_answer`), because the text could answer that question.

## When the machine is off

Jarvis keeps the last known sessions and shows them as *Not connected*. Their pull requests are still
checked, because that comes from GitHub. The prompt buttons are hidden until the machine answers again.
