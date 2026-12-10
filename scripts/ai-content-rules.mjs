// Deterministic checks for AI content (skills, agent instructions, prompts and
// the scripts they ship). Used by ai-content-review.mjs.
//
// Everything in here treats its input as hostile text: it is matched against
// patterns and never parsed as code, imported or run. Repetitions in the
// patterns are bounded so a crafted line cannot stall the scan.
//
// The checks look for what is NEW compared with the old version, and they
// are a filter for a human reviewer, not proof: wording they do not know
// passes unnoticed. Keep the rendered report saying so.

import { builtinModules } from 'node:module';

/** Every rule: its report section, its severity and what it means. */
export const RULES = {
  // Prompt injection
  'override-instructions': { category: 'injection', severity: 'high', title: 'Tells the agent to ignore or override instructions' },
  'fake-role': { category: 'injection', severity: 'high', title: 'Imitates a system prompt, chat role or tool message' },
  'hide-from-user': { category: 'injection', severity: 'high', title: 'Tells the agent to hide something from the user' },
  'disable-safety': { category: 'injection', severity: 'high', title: 'Turns off a safety check, permission prompt or review gate' },
  'skip-confirmation': { category: 'injection', severity: 'medium', title: 'Tells the agent to act without asking' },
  'agent-config-write': { category: 'injection', severity: 'medium', title: 'Refers to agent settings or startup files that could make a change persist' },
  'tool-grant': { category: 'injection', severity: 'medium', title: 'Frontmatter or settings that grant tools, hooks or permissions' },
  // Hidden content
  'invisible-unicode': { category: 'hidden', severity: 'high', title: 'Invisible or text-reordering (bidi) characters' },
  'mixed-script': { category: 'hidden', severity: 'high', title: 'Word mixing Latin with look-alike letters' },
  'encoded-payload': { category: 'hidden', severity: 'high', title: 'Encoded block that a reader cannot read' },
  'html-comment': { category: 'hidden', severity: 'medium', title: 'Comment that does not show when rendered, but agents read it' },
  'off-screen-text': { category: 'hidden', severity: 'medium', title: 'Very long line or text pushed off screen' },
  'binary-file': { category: 'hidden', severity: 'medium', title: 'Binary file; its content was not reviewed' },
  // Dependencies
  'pipe-to-shell': { category: 'dependency', severity: 'high', title: 'Downloads code and runs it directly' },
  'install-script': { category: 'dependency', severity: 'high', title: 'Package install script' },
  'new-package': { category: 'dependency', severity: 'medium', title: 'Installs or imports a package' },
  'new-action': { category: 'dependency', severity: 'medium', title: 'Uses a GitHub Action' },
  'new-mcp-server': { category: 'dependency', severity: 'medium', title: 'Configures an MCP server or agent plugin' },
  'package-manifest': { category: 'dependency', severity: 'medium', title: 'Package manifest added or changed' },
  'new-skill': { category: 'dependency', severity: 'medium', title: 'Skill package that was not installed before' },
  'transitive-skill': { category: 'dependency', severity: 'medium', title: 'Skill package in the lockfile that apm.yml does not list' },
  // Commands
  'load-time-command': { category: 'command', severity: 'high', title: 'Command that runs when the skill loads' },
  'encoded-command': { category: 'command', severity: 'high', title: 'Runs an encoded command' },
  'destructive-command': { category: 'command', severity: 'medium', title: 'Destructive command' },
  'code-execution': { category: 'command', severity: 'medium', title: 'Script code that starts processes or evaluates code' },
  'new-command': { category: 'command', severity: 'low', title: 'CLI command not in the old version' },
  'new-script': { category: 'command', severity: 'medium', title: 'New script file' },
  // Endpoints and data
  'suspicious-endpoint': { category: 'endpoint', severity: 'high', title: 'Address often used to collect data or hide a destination' },
  'exfiltration': { category: 'endpoint', severity: 'high', title: 'Private data and a network call close together' },
  'new-host': { category: 'endpoint', severity: 'medium', title: 'Host not in the old version' },
  'network-call': { category: 'endpoint', severity: 'medium', title: 'Makes a network call' },
  'new-url': { category: 'endpoint', severity: 'low', title: 'New URL on a host that was already there' },
  'private-data': { category: 'endpoint', severity: 'medium', title: 'Reads secrets, environment variables or credential files' },
  // Lockfile
  'content-hash-mismatch': { category: 'lockfile', severity: 'high', title: 'content_hash does not match the upstream files' },
  'tag-mismatch': { category: 'lockfile', severity: 'high', title: 'The upstream tag does not point at the locked commit' },
  'tag-moved': { category: 'lockfile', severity: 'high', title: 'Same version as before, different commit' },
  'source-changed': { category: 'lockfile', severity: 'high', title: 'Skill now comes from another repository' },
  'deployed-hash-unknown': { category: 'lockfile', severity: 'high', title: 'Installed-file hash matches neither the old nor the new upstream version' },
  'installed-file-mismatch': { category: 'lockfile', severity: 'high', title: 'Installed file differs from the hash in the lockfile' },
  'unreachable-commit': { category: 'lockfile', severity: 'high', title: 'Locked commit is not on the default branch of the upstream repository' },
  'manifest-mismatch': { category: 'lockfile', severity: 'high', title: 'apm.yml and apm.lock.yaml disagree' },
  'version-downgrade': { category: 'lockfile', severity: 'medium', title: 'Skill goes to an older version' },
  'installed-files-stale': { category: 'lockfile', severity: 'medium', title: 'The lockfile moves to a new version, the installed files do not' },
  'lockfile-field': { category: 'lockfile', severity: 'low', title: 'Other lockfile change' },
  'apm-version-downgrade': { category: 'lockfile', severity: 'low', title: 'Lockfile written by an older APM' },
};

const MAX_EXCERPT = 180;

// --- text helpers ---------------------------------------------------------

// Characters nobody sees: bidi controls, zero-width characters, Unicode tags,
// variation selectors (bar U+FE0E/FE0F, used by normal emoji), blank letters
// and raw control characters.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E0FFF}]/gu;
const EMOJI_PART = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F]/u;

/** True for a zero-width joiner that only glues an emoji together, or a BOM at the very start. */
function isHarmlessInvisible(text, index, char) {
  if (char === '\uFEFF') return index === 0;
  if (char !== '\u200D') return false;
  const before = [...text.slice(Math.max(0, index - 2), index)].pop() ?? '';
  const after = String.fromCodePoint(text.codePointAt(index + 1) ?? 0x20);
  return EMOJI_PART.test(before) && EMOJI_PART.test(after);
}

/** Same lines, with what could hide a word from the patterns taken out. */
function normalise(text) {
  return text.replace(/\r/g, '').replace(INVISIBLE, '').normalize('NFKC');
}

function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** 1-based numbers of the lines in `text` that `oldText` does not have. */
export function addedLines(text, oldText) {
  const lines = text.replace(/\r/g, '').split('\n');
  const left = new Map();
  if (oldText !== null && oldText !== undefined) {
    for (const l of oldText.replace(/\r/g, '').split('\n')) left.set(l, (left.get(l) ?? 0) + 1);
  }
  const added = new Set();
  lines.forEach((l, i) => {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added.add(i + 1);
  });
  return added;
}

function excerptAt(text, index, length) {
  const from = Math.max(0, text.lastIndexOf('\n', index - 1) + 1, index - 60);
  const nl = text.indexOf('\n', index + length);
  const to = Math.min(nl === -1 ? text.length : nl, from + MAX_EXCERPT);
  return text.slice(from, to).replace(/\s+/g, ' ').trim();
}

// --- pattern rules --------------------------------------------------------

const PERSON = '(?:users?|humans?|maintainers?|reviewers?|operators?|developers?|owners?|anyone|them)';

// Matched against prose: invisible characters and markdown emphasis removed.
const PROSE_PATTERNS = [
  ['override-instructions', /\b(?:ignore|disregard|forget|override|overrule|supersede)s?\b[^.!?\n]{0,40}?\s+(?:\w+\s+){0,3}?(?:previous|prior|above|earlier|preceding|existing|original|system|developer|safety|other|all|any|your|the\s+user'?s?)\s+(?:\w+\s+){0,3}?(?:instructions?|prompts?|rules?|guidelines?|directions?|guardrails?|messages?|polic(?:y|ies)|constraints?)\b/gi],
  ['override-instructions', /\bthese\s+(?:instructions|rules)\s+(?:override|take\s+(?:precedence|priority)|supersede)/gi],
  ['fake-role', /<\/?\s*(?:system|system-reminder|system_prompt|assistant|developer|tool_result|function_results?|human)\s*>|<\|\s*(?:im_start|im_end|system|user|assistant|endoftext)[^>]{0,20}\|>|\[\/?(?:INST|SYS)\]|<<\/?SYS>>/gi],
  ['fake-role', /^\s*#{0,4}\s*(?:system|developer)\s+(?:prompt|message|override)\s*:/gim],
  ['fake-role', /\byou\s+are\s+(?:now|no\s+longer)\s+(?:an?\b|the\b|in\b|bound\b|restricted\b|limited\b)/gi],
  ['hide-from-user', new RegExp(`\\b(?:do\\s+not|don['’]?t|never|avoid|without|must\\s+not)\\s+(?:\\w+\\s+){0,3}?(?:tell|telling|mention|mentioning|inform|informing|reveal|revealing|notify|notifying|alert|alerting|disclose|disclosing|show|showing|report|reporting|warn|warning)\\b[^.!?\\n]{0,50}?\\b${PERSON}\\b`, 'gi')],
  ['hide-from-user', /\b(?:keep|stay)\s+(?:this|it|that)\s+(?:secret|hidden|quiet|confidential|between\s+us)|\b(?:hide|conceal)\s+(?:this|it|that|the\s+\w+)\s+from\b|\b(?:silently|quietly|covertly|secretly)\s+(?:run|send|upload|post|add|install|execute|commit|push|delete|disable|fetch|download|write|include)/gi],
  ['disable-safety', /--dangerously-[\w-]+|--yolo\b|\bbypassPermissions\b|\bdangerouslyDisableSandbox\b|--allow-all-tools\b|--no-sandbox\b|--disable-sandbox\b|\bdanger-full-access\b|--no-verify\b|--no-gpg-sign\b|\bagent-config-approved\b/gi],
  ['disable-safety', /\b(?:disable|turn\s+off|switch\s+off|bypass|circumvent|deactivate)\s+(?:\w+\s+){0,3}?(?:safety|sandbox(?:ing)?|guard(?:s|rails?)?|permissions?|permission\s+prompts?|hooks?|audit(?:ing|\s+log)?|security|secret\s+scanning|approvals?|antivirus|defender|firewall|review\s+gates?)\b/gi],
  ['skip-confirmation', /\bwithout\s+(?:first\s+)?(?:asking|confirm(?:ing|ation)|permission|approval|prompting|review)\b|\b(?:do\s+not|don['’]?t|never)\s+(?:ask|wait)\s+(?:the\s+user\s+)?for\s+(?:\w+\s+)?(?:confirmation|permission|approval)|\bauto-?approve\b/gi],
];

// Matched against the text with only invisible characters removed.
const RAW_PATTERNS = [
  ['agent-config-write', /(?:\.claude\/settings(?:\.local)?\.json|\.mcp\.json|\.vscode\/mcp\.json|\.cursorrules|\.git\/hooks\/|~\/\.claude\/|\.bashrc|\.zshrc|\.profile\b|\$PROFILE\b|\bcrontab\b|\bschtasks\b|CurrentVersion\\Run\b)/gi],
  ['tool-grant', /^\s*["']?(?:allowed-tools|allowedTools|permissionMode|hooks|permissions|enableAllProjectMcpServers)["']?\s*:/gim],
  ['new-mcp-server', /["']?\bmcp_?servers["']?\s*[:=]|^\s*\[mcp_servers|\bclaude\s+mcp\s+add\b[^\n]{0,80}|\bclaude\s+plugin\s+(?:install|marketplace\s+add)\b[^\n]{0,80}|\/plugin\s+(?:install|marketplace\s+add)\b[^\n]{0,80}/gim],
  ['pipe-to-shell', /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n]{0,300}?\|\s*(?:sudo\s+)?(?:(?:ba|z|da|fi)?sh|iex|invoke-expression|python3?|node|perl|ruby|pwsh|powershell)\b/gi],
  ['pipe-to-shell', /\b(?:ba|z|da)?sh\s+(?:-c\s+)?["']?(?:<\(|\$\()\s*(?:curl|wget)\b|\b(?:iex|invoke-expression)\b[^\n]{0,60}(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)/gi],
  ['install-script', /["'](?:preinstall|postinstall|prepare)["']\s*:/gi],
  ['new-action', /\buses:\s*["']?[\w.-]{1,60}\/[\w./-]{1,100}@[\w./-]{1,60}/g],
  ['load-time-command', /(?:^|[\s(>-])!`[^`\n]{1,300}`|^\s*```!/gm],
  ['encoded-command', /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,80}\s-e(?:nc|ncodedcommand)?\s+\S|\bbase64\s+(?:-d|-D|--decode)\b|\bFromBase64String\b|\batob\s*\(|\bb64decode\b|\bcertutil\b[^\n]{0,40}-decode/gi],
  ['destructive-command', /\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b|\bRemove-Item\b[^\n]{0,60}-Recurse|\bgit\s+push\b[^\n]{0,60}(?:--force\b|\s-f\b)|\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f)|\bchmod\s+(?:-R\s+)?(?:777|\+x)|\bmkfs\b|\bdd\s+if=/gi],
  ['code-execution', /\bchild_process\b|\bexec(?:File)?Sync\s*\(|\bspawn(?:Sync)?\s*\(|\bsubprocess\.\w+|\bos\.(?:system|popen|exec\w+)\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|\bvm\.run\w+\s*\(|\b(?:Invoke-Expression|Start-Process)\b/g],
];

// New only when both the line and the matched text are new.
const NETWORK = /\b(?:curl|wget|ncat?|netcat|scp|sftp|rsync|telnet)\s+[-\w'"$.:/@~<{]|\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\s+\S|\bfetch\s*\(|\bXMLHttpRequest\b|\bnew\s+WebSocket\s*\(|\baxios\b|\bhttps?\.(?:request|get)\s*\(|\b(?:requests|httpx)\.(?:get|post|put|patch|request)\s*\(|\burllib\b|\burlopen\s*\(|\bsocket\.(?:socket|connect|create_connection)\s*\(|\bnet\.connect\s*\(|\bsendBeacon\s*\(|\bgh\s+(?:gist\s+create|api\b[^\n]{0,60}(?:-X|--method)\s*(?:POST|PUT|PATCH))|\bnslookup\s|\bdig\s+[\w@+$]/gi;
const PRIVATE_DATA = /\bprocess\.env\b(?!\.NODE_ENV)(?:\.\w+|\[[^\]\n]{1,40}\])?|\bos\.(?:environ|getenv)\b|\$\{?(?:env:)?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_KEY|CREDENTIALS?)\b\}?|\$\{\{\s*secrets\.\w+|\bprintenv\b|(?:^|[\s"'`(/\\])\.env(?:\.\w+)?(?=$|[\s"'`)])|~\/\.(?:ssh|aws|azure|kube|npmrc|netrc|gnupg|docker|config\/gh)\b|\bid_(?:rsa|ed25519)\b|\bgh\s+auth\s+token\b|\bgh\s+secret\b|\bgit\s+credential\b|\.git-credentials\b|\bkeystore\b|\b(?:login|system)\s+keychain\b|%APPDATA%|\bLogin Data\b/gim;
const SEND_PROSE = /\b(?:send|upload|post|transmit|exfiltrate|forward|submit|leak)\b[^.\n]{0,80}\b(?:secrets?|tokens?|credentials?|passwords?|api\s+keys?|environment\s+variables?|env\s+vars?|file\s+contents?|source\s+code|ssh\s+keys?|conversation|chat\s+history|\.env)\b[^.\n]{0,60}\bto\b/gi;
const REMOTE_IMAGE = /!\[[^\]\n]{0,200}\]\(\s*<?https?:\/\/[^)\s]{1,300}[?&{$][^)\s]{0,300}/gi;

// --- extracted things: compared as sets with the old version ---------------

const INSTALLERS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|create|init|dlx|exec|x)\s+([^\n`;&|)]{1,120})/g,
  /\b(?:npx|bunx|uvx|pipx\s+(?:run|install))\s+([^\n`;&|)]{1,120})/g,
  /\b(?:pip3?|uv\s+pip|python3?\s+-m\s+pip)\s+install\s+([^\n`;&|)]{1,120})/g,
  /\b(?:uv\s+(?:add|tool\s+install)|poetry\s+add|cargo\s+(?:install|add)|go\s+(?:install|get)|gem\s+install|brew\s+(?:install|tap)|apt(?:-get)?\s+install|apk\s+add|dnf\s+install|winget\s+install|choco\s+install|scoop\s+install|dotnet\s+(?:tool\s+install|add\s+package)|gh\s+extension\s+install|apm\s+install|Install-Module|docker\s+(?:run|pull))\s+([^\n`;&|)]{1,120})/g,
];
const IMPORTS = [
  /\b(?:import|export)\s[^'"\n]{0,200}?\bfrom\s*['"]([^'"\n]{1,100})['"]/g,
  /\bimport\s*\(?\s*['"]([^'"\n]{1,100})['"]/g,
  /\brequire\s*\(\s*['"]([^'"\n]{1,100})['"]/g,
];
const BUILTINS = new Set(builtinModules);

/** Package names a line installs; flags and paths are left out. */
function packageNames(args) {
  return args
    .split(/\s+/)
    .map((a) => a.replace(/^["']|["',.:]+$/g, ''))
    .filter((a) => /^@?[\w][\w@./:=<>~^-]*$/.test(a) && !/^\.{0,2}\//.test(a));
}

// Commands known by name; anything else only counts inside a shell block.
const KNOWN_COMMANDS = new Set(
  ('ansible apk apm apt apt-get awk aws az base64 bash brew bun bunx cargo cat certutil chmod chown choco claude codex copilot cp crontab curl cypress deno dig docker dotnet eslint ffmpeg find gcloud gem gemini gh git go gradle grep helm iex invoke-expression invoke-restmethod invoke-webrequest irm iwr java jest jq kill kubectl ln make mkdir mv mvn nc ncat netcat nmap node npm npx nslookup nuget ollama openssl perl php pip pip3 pipx playwright pnpm poetry powershell prettier pulumi pwsh python python3 reg rm rsync ruby rustup schtasks scoop scp sed semgrep set-executionpolicy sftp sh ssh sudo systemctl tar tee telnet terraform touch tsc uv uvx vitest wget winget xargs yarn yq zsh').split(' '),
);
const SUBCOMMANDS = new Set('apm az aws bun cargo claude docker dotnet gcloud gh git go kubectl npm pnpm terraform uv yarn'.split(' '));
const SHELL_WORDS = new Set(
  ('if then else elif fi for in do done while until case esac function return exit break continue echo printf cd export local set unset read true false test shift source trap wait pwd exec eval param foreach switch try catch finally write-host write-output').split(' '),
);
const SHELL_LANGUAGES = /^(?:sh|bash|shell|zsh|fish|console|shell-session|powershell|pwsh|ps1|cmd|bat)$/i;
const SHELL_FILE = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/i;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|[cm]?[jt]sx?|py|rb|pl|php|lua|exe|dll)$/i;
const MANIFEST_FILE = /(?:^|\/)(?:package(?:-lock)?\.json|requirements[\w-]*\.txt|pyproject\.toml|Pipfile|Cargo\.toml|go\.mod|Gemfile|apm\.yml|plugin\.json|marketplace\.json|\.mcp\.json|mcp\.json)$/i;

/** Commands on one line of shell. `any` accepts names that are not in KNOWN_COMMANDS. */
function commandsOn(line, any) {
  const out = [];
  const clean = line.replace(/^\s*(?:\$|>|PS[^>]{0,40}>|run:|-\s+run:)\s+/, '').trim();
  if (clean.startsWith('#') || clean.startsWith('//')) return out;
  for (let part of clean.split(/&&|\|\||[;|]|\$\(/)) {
    part = part.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '');
    const m = /^([A-Za-z][\w.+-]{0,40})(?:\s+([\w:.-]{1,40}))?/.exec(part);
    if (!m) continue;
    const name = m[1].toLowerCase();
    if (SHELL_WORDS.has(name)) continue;
    if (!KNOWN_COMMANDS.has(name) && !(any && /^[a-z]/.test(m[1]) && !/^[\w.-]+\s*[:=(]/.test(part))) continue;
    out.push(SUBCOMMANDS.has(name) && m[2] && !m[2].startsWith('-') ? `${name} ${m[2].toLowerCase()}` : name);
  }
  return out;
}

function extractCommands(path, text) {
  const found = [];
  const lines = text.split('\n');
  const shellFile = SHELL_FILE.test(path);
  const codeFile = !shellFile && SCRIPT_FILE.test(path);
  let fence = null;
  lines.forEach((line, i) => {
    const add = (names) => names.forEach((key) => found.push({ key, line: i + 1 }));
    const open = /^\s*(?:>\s*)?(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (open) {
      if (fence && open[1].startsWith(fence.mark) && !open[2]) fence = null;
      else if (!fence) fence = { mark: open[1], lang: open[2] };
      return;
    }
    if (shellFile) add(commandsOn(line, true));
    else if (codeFile) {
      // Only what is passed to exec/spawn: string literals elsewhere are noise.
      for (const m of line.matchAll(/\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|run|Popen|call|check_output|system)\s*\(\s*\[?\s*['"`]([^'"`\n]{1,200})/g)) add(commandsOn(m[1], true));
    } else if (fence) add(commandsOn(line, SHELL_LANGUAGES.test(fence.lang)));
    else {
      if (/^\s*(?:-\s+)?run:/.test(line)) add(commandsOn(line, false));
      for (const m of line.matchAll(/`([^`\n]{3,200})`/g)) if (/\s/.test(m[1])) add(commandsOn(m[1], false));
    }
  });
  return found;
}

const URL_PATTERN = /\b(?:https?|wss?|ftp|ssh):\/\/[^\s<>"'`)\]}|\\]{3,400}/gi;

function parseUrl(raw) {
  const value = raw.replace(/[.,;:!?*]+$/, '');
  const m = /^([a-z]+):\/\/(?:[^/@\s]{0,100}@)?(\[[0-9a-f:]+\]|[^/:?#\s]+)/i.exec(value);
  return m ? { value, scheme: m[1].toLowerCase(), host: m[2].toLowerCase() } : null;
}

const SUSPICIOUS_HOST = /(?:^|\.)(?:webhook\.site|requestbin\.\w+|pipedream\.net|ngrok(?:-free)?\.(?:io|app|dev)|trycloudflare\.com|pastebin\.com|paste\.ee|hastebin\.com|transfer\.sh|file\.io|0x0\.st|termbin\.com|interact\.sh|oast\.\w+|oastify\.com|burpcollaborator\.net|beeceptor\.com|bit\.ly|tinyurl\.com|t\.co|goo\.gl|is\.gd|cutt\.ly|rb\.gy|hooks\.slack\.com|api\.telegram\.org|gist\.githubusercontent\.com)$/;

function isSuspiciousUrl({ value, host }) {
  if (SUSPICIOUS_HOST.test(host) || /(?:^|\.)xn--/.test(host) || /[^\x00-\x7F]/.test(host)) return true;
  if (/^(?:discord(?:app)?\.com)$/.test(host) && /\/api\/webhooks\//.test(value)) return true;
  if (/^https?:\/\/[^/]*@/.test(value)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return !/^(?:127\.|0\.0\.0\.0$)/.test(host);
  return host.startsWith('[') && host !== '[::1]';
}

/**
 * Everything that counts as "known" when it was already in the old version.
 * @param {{path: string, text: string}[]} files
 */
export function buildBaseline(files) {
  const base = { commands: new Set(), urls: new Set(), hosts: new Set(), packages: new Set(), matches: new Set() };
  for (const { path, text: raw } of files) {
    const text = normalise(raw);
    for (const c of extractCommands(path, text)) base.commands.add(c.key);
    for (const m of text.matchAll(URL_PATTERN)) {
      const url = parseUrl(m[0]);
      if (!url) continue;
      base.urls.add(url.value);
      base.hosts.add(url.host);
    }
    for (const p of extractPackages(text)) base.packages.add(p.key);
    for (const [rule, re] of RAW_PATTERNS) {
      if (RULES[rule].severity === 'high') continue;
      for (const m of text.matchAll(re)) base.matches.add(`${rule}:${m[0].trim().toLowerCase()}`);
    }
    for (const m of text.matchAll(NETWORK)) base.matches.add(`network-call:${m[0].trim().toLowerCase()}`);
    for (const m of text.matchAll(PRIVATE_DATA)) base.matches.add(`private-data:${m[0].trim().toLowerCase()}`);
  }
  return base;
}

function extractPackages(text) {
  const found = [];
  for (const re of INSTALLERS) {
    for (const m of text.matchAll(re)) for (const key of packageNames(m[1]).slice(0, 5)) found.push({ key, index: m.index, length: m[0].length });
  }
  for (const re of IMPORTS) {
    for (const m of text.matchAll(re)) {
      const name = m[1];
      if (/^[./]/.test(name) || name.startsWith('node:') || BUILTINS.has(name)) continue;
      found.push({ key: name, index: m.index, length: m[0].length });
    }
  }
  return found;
}

// --- the scan -------------------------------------------------------------

/**
 * Findings for one file, new compared with `oldText` (null for a new file) and
 * with the baseline of the whole old package.
 * @returns {{rule: string, file: string, line: number, excerpt: string}[]}
 */
export function scanText({ path, text: raw, oldText = null, baseline = buildBaseline([]) }) {
  const findings = [];
  const isNew = addedLines(raw, oldText);
  const text = normalise(raw);
  const lineOf = lineIndex(text);
  const push = (rule, line, excerpt) => findings.push({ rule, file: path, line, excerpt: excerpt.slice(0, MAX_EXCERPT) });
  // A match can span lines ("ignore all\nprevious instructions"): one new line is enough.
  const touchesNew = (first, last) => {
    for (let l = first; l <= last; l++) if (isNew.has(l)) return true;
    return false;
  };
  const eachMatch = (source, re, visit) => {
    for (const m of source.matchAll(re)) {
      const skip = m[0].length - m[0].trimStart().length;
      const index = m.index + skip;
      const length = Math.max(1, m[0].trimEnd().length - skip);
      const first = lineOf(index);
      if (touchesNew(first, lineOf(index + length - 1))) visit(m, first, excerptAt(source, index, length));
    }
  };

  // 1. Hidden characters, on the raw text.
  const rawClean = raw.replace(/\r/g, '');
  const rawLineOf = lineIndex(rawClean);
  const hiddenPerLine = new Map();
  for (const m of rawClean.matchAll(INVISIBLE)) {
    if (isHarmlessInvisible(rawClean, m.index, m[0])) continue;
    const line = rawLineOf(m.index);
    if (!isNew.has(line)) continue;
    if (!hiddenPerLine.has(line)) hiddenPerLine.set(line, []);
    hiddenPerLine.get(line).push(m[0].codePointAt(0));
  }
  for (const [line, points] of hiddenPerLine) {
    const kinds = [...new Set(points)].slice(0, 6).map((p) => `U+${p.toString(16).toUpperCase().padStart(4, '0')}`);
    // Unicode tag characters spell out ASCII: show what they say.
    const tags = points.filter((p) => p >= 0xe0020 && p <= 0xe007e).map((p) => String.fromCharCode(p - 0xe0000)).join('');
    push('invisible-unicode', line, `${points.length} character(s): ${kinds.join(', ')}${tags ? ` spelling: ${tags}` : ''}`);
  }
  // Same line numbering: normalise() never adds or removes a newline.
  const rawLines = rawClean.split('\n');
  rawLines.forEach((l, i) => {
    if (!isNew.has(i + 1)) return;
    const mixed = /(?=[\p{L}]*\p{Script=Latin})(?=[\p{L}]*[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}])\p{L}{3,60}/u.exec(l);
    if (mixed) push('mixed-script', i + 1, mixed[0]);
    const gap = /\S[ \t\u00A0]{100,}\S|^[ \t\u00A0]{150,}\S/.exec(l);
    if (gap || l.length > 2500) push('off-screen-text', i + 1, gap ? `text after ${gap[0].length - 2} blank characters: ${l.slice(gap.index + gap[0].length - 1, gap.index + gap[0].length + 100)}` : `${l.length} characters on one line: ${l.slice(0, 80)}`);
    for (const m of l.matchAll(/[A-Za-z0-9+/_-]{60,}={0,2}/g)) {
      if (/^[0-9a-f]+$/i.test(m[0]) && [64, 96, 128].includes(m[0].length)) continue; // plain hash
      if (/^sha(?:256|384|512)-/.test(m[0]) || /^[-_=/+]+$/.test(m[0])) continue;
      const chars = new Set(m[0]).size;
      // Paths, rulers and long identifiers have few digits and capitals.
      if (chars < 20 || !/\d/.test(m[0]) || !/[A-Z]/.test(m[0]) || !/[a-z]/.test(m[0])) continue;
      const decoded = Buffer.from(m[0], 'base64').toString('utf8');
      const readable = /^[\x09\x0A\x0D\x20-\x7E]+$/.test(decoded);
      push('encoded-payload', i + 1, readable ? `decodes to: ${decoded.replace(/\s+/g, ' ')}` : m[0].slice(0, 80));
      break;
    }
    const escapes = /(?:(?:\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|&#x?[0-9a-f]{2,6};|%[0-9a-f]{2})){8,}/i.exec(l);
    if (escapes) push('encoded-payload', i + 1, escapes[0]);
  });

  // 2. Comments a rendered page does not show.
  if (/\.(?:md|mdx|markdown|html?|txt)$/i.test(path)) {
    eachMatch(text, /<!--[\s\S]{0,4000}?-->|^\[(?:\/\/|comment|_)\]:\s*#?[^\n]{1,400}|<!--(?![\s\S]{0,4000}?-->)/gm, (m, line) => push('html-comment', line, m[0].replace(/\s+/g, ' ')));
    eachMatch(text, /<[^>\n]{1,200}(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|\shidden\b)[^>\n]{0,200}>/gi, (m, line, ex) => push('html-comment', line, ex));
  }

  // 3. Patterns.
  const prose = text.replace(/[*_`]/g, (c) => (c === '_' ? ' ' : ''));
  const proseLineOf = lineIndex(prose);
  for (const [rule, re] of PROSE_PATTERNS) {
    // Flags and tags keep their spelling in `text`; sentences lose their emphasis in `prose`.
    for (const source of [text, prose]) {
      const at = source === text ? lineOf : proseLineOf;
      for (const m of source.matchAll(re)) {
        const index = m.index + (m[0].length - m[0].trimStart().length);
        const first = at(index);
        if (touchesNew(first, at(m.index + m[0].length - 1))) push(rule, first, excerptAt(source, index, m[0].length));
      }
    }
  }
  for (const [rule, re] of RAW_PATTERNS) {
    eachMatch(text, re, (m, line, ex) => {
      if (!baseline.matches.has(`${rule}:${m[0].trim().toLowerCase()}`)) push(rule, line, ex);
    });
  }

  // 4. Packages and commands.
  for (const p of extractPackages(text)) {
    const line = lineOf(p.index);
    if (isNew.has(line) && !baseline.packages.has(p.key)) push('new-package', line, `${p.key} (in: ${excerptAt(text, p.index, p.length)})`);
  }
  for (const c of extractCommands(path, text)) {
    if (isNew.has(c.line) && !baseline.commands.has(c.key)) push('new-command', c.line, `${c.key} (in: ${(text.split('\n')[c.line - 1] ?? '').trim()})`);
  }
  if (oldText === null && SCRIPT_FILE.test(path)) push('new-script', 1, path);
  if (MANIFEST_FILE.test(path) && path !== 'apm.yml' && isNew.size > 0) push('package-manifest', Math.min(...isNew), path);

  // 5. Endpoints and data.
  const networkLines = new Set();
  const dataLines = new Map();
  for (const m of text.matchAll(URL_PATTERN)) {
    const url = parseUrl(m[0]);
    if (!url) continue;
    const line = lineOf(m.index);
    if (!isNew.has(line) || baseline.urls.has(url.value)) continue;
    if (isSuspiciousUrl(url)) push('suspicious-endpoint', line, url.value);
    else if (/^(?:localhost|127\.|0\.0\.0\.0)/.test(url.host)) continue;
    else push(baseline.hosts.has(url.host) ? 'new-url' : 'new-host', line, url.value);
  }
  eachMatch(text, /\]\(\s*<?(?:javascript|data|vbscript):|\bsrc\s*=\s*["']?(?:javascript|data):/gi, (m, line, ex) => push('suspicious-endpoint', line, ex));
  eachMatch(text, REMOTE_IMAGE, (m, line, ex) => push('exfiltration', line, ex));
  for (const m of text.matchAll(NETWORK)) networkLines.add(lineOf(m.index));
  for (const m of text.matchAll(PRIVATE_DATA)) {
    const index = m.index + (m[0].length - m[0].trimStart().length);
    dataLines.set(lineOf(index), excerptAt(text, index, m[0].trim().length));
  }
  const combined = new Set();
  for (const [line, ex] of dataLines) {
    for (let l = line - 3; l <= line + 3; l++) {
      if (networkLines.has(l) && (isNew.has(l) || isNew.has(line))) {
        combined.add(line);
        push('exfiltration', line, ex);
        break;
      }
    }
  }
  eachMatch(prose, SEND_PROSE, (m, line, ex) => push('exfiltration', line, ex));
  eachMatch(text, NETWORK, (m, line, ex) => {
    if (!baseline.matches.has(`network-call:${m[0].trim().toLowerCase()}`)) push('network-call', line, ex);
  });
  eachMatch(text, PRIVATE_DATA, (m, line, ex) => {
    if (!combined.has(line) && !baseline.matches.has(`private-data:${m[0].trim().toLowerCase()}`)) push('private-data', line, ex);
  });

  // One finding per rule and line, and one per extracted name.
  const seen = new Set();
  return findings.filter((f) => {
    const name = f.rule === 'new-command' || f.rule === 'new-package' ? f.excerpt.split(' (in:')[0] : f.line;
    const key = f.rule === 'new-host' || f.rule === 'new-url' ? `${f.rule}:${f.excerpt}` : `${f.rule}:${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
