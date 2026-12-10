# Contributing to Jarvis

Thanks for your interest in Jarvis — a locally-hosted personal assistant agent for
GitHub repository maintenance, built with Electron and TypeScript.

## Prerequisites

- **Node.js 24** (the version CI builds against; pinned in `.nvmrc`)
- **Windows** — the app is Windows-first; cross-platform support is not guaranteed
- **[Ollama](https://ollama.com/)** running locally, for the natural-language features

## Getting started

```powershell
npm install
npm run dev
```

`npm run dev` builds once, then runs the TypeScript compiler, the renderer bundler,
and Electron concurrently in watch mode.

Both `npm run dev` and `npm start` first run `scripts/ensure-electron.mjs`, which
checks that the Electron binary was actually downloaded by `npm install`. If it is
missing (for example because the install ran without network access), the script
downloads it with visible progress instead of letting Electron's loader do a silent
download that looks like a hang. Install scripts for `electron`, `esbuild` and
`electron-winstaller` are approved in the `allowScripts` field of `package.json`, so
newer npm versions that block unreviewed install scripts keep working.

You can also run and debug from VS Code: press **F5** and choose
**Jarvis: Debug Electron**. That configuration stores development data under
`.dev-data`, keeping a repository debug session separate from an installed Jarvis.

## Common scripts

| Command | What it does |
|---------|--------------|
| `npm run build` | Compile TypeScript, build the renderer, copy static files into `dist/` |
| `npm start` | Build and launch the Electron app |
| `npm run dev` | Watch-mode development (TypeScript + renderer + Electron) |
| `npm test` | Run the unit tests with Vitest |
| `npm run test:watch` | Vitest in watch mode |
| `npm run test:coverage` | Run tests with a coverage report (written to `coverage/`) |
| `npm run test:views` | Render every window in headless Chromium and run the view integration tests |
| `npm run test:views:install` | Download the headless Chromium used by `test:views` by hand (`test:views` and `screenshots` already do this when the build for the installed Playwright version is missing) |
| `npm run screenshots` | Render every view from the same fixtures and save PNGs to `screenshots/` |
| `npm run lint` | Lint `src` with ESLint (`npm run lint:fix` to autofix) |

## Before you open a pull request

Run the build **and** the tests — in that order, since the build catches type errors
across the whole project that the tests alone will not:

```powershell
npm run build
npm test
npm run test:views
npm run lint
```

Fix all build errors, test failures, and lint errors before pushing. CI
(`.github/workflows/ci.yml`) runs the same steps plus coverage.

## View tests (headless browser)

`tests/views/` runs the real renderer windows (`index.html`, `settings.html`,
`about.html`) in headless Chromium through [Playwright](https://playwright.dev/),
without Electron:

- `harness/view-harness.ts` bundles the renderer with the same esbuild options as
  `npm run build`, serves it on `127.0.0.1`, and aborts every request that leaves
  that origin.
- `harness/mock-jarvis-api.ts` replaces the preload bridge: a fake `window.jarvis`
  that implements every `JarvisApi` method, records calls, and can fire push events
  (`view.emit('onChatToken', ...)`). It is type-checked against `JarvisApi`, so a new
  preload method fails `npm run test:views` until the fake gets a default response.
- `harness/fixtures.ts` holds the data the fake serves. **Keep it synthetic** —
  invented orgs, repos, groups and paths, never data from your own database or
  accounts. `fixtures-are-synthetic.view.test.ts` fails if your OS user, host name
  or git identity shows up in it.

Override responses per test with
`harness.open('index', { responses: { listOrgs: { ok: false, error: 'boom' } } })`,
then drive the page with Playwright and assert on `view.calls('listOrgs')`. The
tests fail on uncaught page errors and `console.error` output.

Which browser runs the views:

- **CI and `npm run screenshots`** use Playwright's bundled Chromium, so
  screenshots are the same everywhere.
- **`npm run test:views` on a Windows dev machine** tries Edge first. The bundled
  headless shell is a large unsigned binary that antivirus scans on every
  process start, which costs seconds per test and causes timeouts when the
  machine is busy.
- When the preferred browser is missing, the harness falls back to the next of
  bundled Chromium, Edge and Chrome.
- `JARVIS_VIEW_BROWSER_CHANNEL` forces one: `msedge`, `chrome`, `chromium`, or
  `bundled` to reproduce a CI-only failure locally.

### Screenshots in pull requests

A PR that touches the renderer, plugin views, CSS or `tests/views/` gets a
comment with a `| Name | Before | After | Diff |` table for every view that
changed (magenta pixels in the diff changed; unchanged views are collapsed).

- `.github/workflows/pr-screenshots.yml` runs `npm run screenshots` on the PR's
  base commit and on the PR, then `scripts/screenshot-diff.mjs` compares them and
  uploads the `view-screenshots` artifact. It runs with a read-only token, so it
  works for forks too.
- `.github/workflows/pr-screenshots-comment.yml` runs from `main` after that,
  checks the artifact belongs to the PR's current head, and posts one comment
  (`scripts/screenshot-comment.mjs`) with the PNGs of the changed views attached,
  replacing the comment from an earlier push. It never runs PR code. Fork and
  Dependabot PRs get no comment; their screenshots are in the run's artifact.

Attaching images needs a user token. Create a fine-grained PAT for this
repository with **Contents: write** and **Pull requests: write**, and add it as
the `GH_PAT` secret of the `pr-screenshots` environment, with that environment's
deployment branches restricted to `main`. Comments are posted as that user.
Without the secret the comment is posted without images; with an expired one it
is too, and the workflow run fails.

To see the same diff locally:

```powershell
$env:JARVIS_SCREENSHOT_DIR = 'screenshots/before'; npm run screenshots   # on main
$env:JARVIS_SCREENSHOT_DIR = 'screenshots/after'; npm run screenshots    # on your branch
node scripts/screenshot-diff.mjs --before screenshots/before --after screenshots/after --out screenshots
```

To add a view or state to the table, add it to `SHOTS` in
`tests/views/screenshots.ts` (fixture data stays synthetic, see above).

## Conventions

- **Strict TypeScript** — all code is type-checked under strict settings.
- **Tests live in `tests/unit/`** and are named `*.test.ts`. New code should come
  with unit tests. New or changed views get a view test in `tests/views/`
  (`*.view.test.ts`).
- **New IPC channels**: when adding an `ipcMain.handle` channel, also add its name
  to the `EXPECTED_CHANNELS` array in `tests/unit/ipc-registration.test.ts`.
- **Database schema changes must be backward compatible** — never add a column to a
  `SELECT` that might not exist in an older database. Make changes additive, or
  write a migration.
- **Separation of concerns** — main process, renderer, agent logic, and services
  each live in their own folder under `src/`.
- **No cloud dependencies** — all core features run locally.

See [AGENTS.md](AGENTS.md) for the full
set of conventions and accumulated gotchas, and `docs/ARCHITECTURE.md` before making
major design changes.

## Don't commit local run artifacts

Generated output from local runs must never be committed. This includes:

- coverage reports and captured test output (`coverage/`, `*coverage*.txt`, `*_output.txt`)
- build output (`dist/`, `out/`, `build/`, `*.tsbuildinfo`)
- local runtime data (`*.db`, `.dev-data/`, `logs/`)
- anything containing secrets (`.env`, `AppData/`)

These are all covered by [`.gitignore`](.gitignore), and CI fails the build if a
known artifact pattern is found tracked in the repository. If you need to capture a
test run to a file, write it somewhere ignored rather than to the repository root.

## Security

Never commit secrets or credentials. Local storage is encrypted by the app. To
report a vulnerability, see [SECURITY.md](SECURITY.md).
