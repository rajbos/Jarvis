// Turns the report of ai-content-review.mjs into markdown for the PR comment
// and the step summary, and checks such a report when it arrives as an artifact.
//
// The report quotes hostile text, and the comment job has a write token. All of
// that text therefore goes through code() or block() here, and only here:
// inside a code span or a fence GitHub renders no mentions, links, images or
// HTML. Titles and section names come from RULES, never from the report.

import { RULES } from './ai-content-rules.mjs';

export const COMMENT_MARKER = '<!-- jarvis-ai-content-review -->';

// GitHub rejects comments over 65536 characters and step summaries over 1 MiB
// (counted in bytes; characters can take up to 4 of those).
export const COMMENT_LIMIT = 60_000;
export const SUMMARY_LIMIT = 240_000;

const SEVERITIES = ['high', 'medium', 'low'];
const SEVERITY_LABEL = { high: '🔴 High', medium: '🟡 Medium', low: '⚪ Low' };
const CATEGORIES = [
  ['injection', 'Prompt injection'],
  ['hidden', 'Hidden content'],
  ['dependency', 'New dependencies'],
  ['command', 'New commands'],
  ['endpoint', 'New endpoints and data access'],
  ['lockfile', 'Lockfile consistency'],
];
const MAX_FINDINGS = 500;

/** Makes what cannot be seen visible, and URLs unclickable. */
export function defang(value) {
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180D\u3164\uFE00-\uFE0D\uFFA0\u{E0100}-\u{E01EF}]/gu, (c) =>
      c === '\n' || c === '\t' ? c : `⟨U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`)
    .replace(/\b(h)tt(ps?)(?=:\/\/)/gi, '$1xx$2')
    .replace(/:\/\//g, '[:]//');
}

/** Untrusted text as one inline code span. */
export function code(value, max = 200) {
  let s = defang(value).replace(/\s+/g, ' ').trim().replace(/`/g, "'");
  if ([...s].length > max) s = `${[...s].slice(0, max).join('')}…`;
  return `\`${s || ' '}\``;
}

/** A code span for a table cell. Pipes are replaced: an escaped one can be unescaped by a backslash before it. */
const cell = (value, max) => code(String(value).replaceAll('|', '¦'), max);

/** Untrusted text as a fenced block, with a fence longer than any inside it. */
export function block(value, lang = 'text') {
  const s = defang(value);
  const longest = Math.max(2, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${s}\n${fence}`;
}

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,100}$/;

/**
 * Rebuilds a report field by field. Throws when it is not a report at all;
 * cuts what is too long and drops findings of unknown rules, and says so.
 */
export function validateReport(raw) {
  if (!isObject(raw) || raw.schema !== 1) throw new Error('not an AI content report');
  if (!Array.isArray(raw.findings) || !Array.isArray(raw.notChecked) || !Array.isArray(raw.packages) || !Array.isArray(raw.files)) {
    throw new Error('AI content report is missing a section');
  }
  const notChecked = list(raw.notChecked, 100).filter(isObject).map((n) => ({ what: text(n.what, 300), why: text(n.why, 300) }));
  const findings = list(raw.findings, MAX_FINDINGS)
    .filter((f) => isObject(f) && typeof f.rule === 'string' && Object.hasOwn(RULES, f.rule))
    .map((f) => ({ rule: f.rule, source: text(f.source, 200), file: text(f.file, 300), line: count(f.line), excerpt: text(f.excerpt, 400), copies: count(f.copies) }));
  if (findings.length < raw.findings.length) {
    notChecked.push({ what: 'Findings list', why: `${raw.findings.length - findings.length} finding(s) did not fit in the report` });
  }
  return {
    schema: 1,
    headSha: SHA.test(raw.headSha) ? raw.headSha : '',
    files: list(raw.files, 500).map((f) => text(f, 300)).filter(Boolean),
    packages: list(raw.packages, 50).filter(isObject).map((p) => ({
      name: text(p.name, 100),
      repo: REPO.test(p.repo) ? p.repo : '',
      path: text(p.path, 200),
      change: ['added', 'updated', 'removed'].includes(p.change) ? p.change : 'updated',
      oldRef: text(p.oldRef, 80),
      newRef: text(p.newRef, 80),
      oldCommit: SHA.test(p.oldCommit) ? p.oldCommit : '',
      newCommit: SHA.test(p.newCommit) ? p.newCommit : '',
      hash: ['verified', 'mismatch', 'unknown'].includes(p.hash) ? p.hash : 'unknown',
      files: list(p.files, 300).filter(isObject).map((f) => ({
        path: text(f.path, 300),
        status: ['added', 'changed', 'removed'].includes(f.status) ? f.status : 'changed',
        added: count(f.added),
        removed: count(f.removed),
      })),
      diff: text(p.diff, 400_000),
    })),
    findings,
    notChecked,
  };
}

const severityOf = (f) => RULES[f.rule].severity;

export function verdict(report) {
  const n = (s) => report.findings.filter((f) => severityOf(f) === s).length;
  const counts = SEVERITIES.filter((s) => n(s)).map((s) => `${n(s)} ${s}`).join(', ');
  // "Could not check" comes first: it must never read as clean.
  if (report.notChecked.length > 0) {
    return `⚠\uFE0F **Could not check everything.** ${report.notChecked.length} item(s) were not reviewed${counts ? `; findings in the rest: ${counts}` : ''}. Do not read this as clean.`;
  }
  if (n('high')) return `🔴 **Look closely before approving.** Findings: ${counts}.`;
  if (counts) return `🟡 **Nothing high.** Worth a look: ${counts}.`;
  return '🟢 **The checks found nothing.**';
}

function refCell(ref, commit) {
  const short = commit ? commit.slice(0, 7) : '';
  if (!ref && !short) return '—';
  return !ref || ref === commit ? `\`${short}\`` : `${code(ref, 60).replace(/\|/g, '\\|')}${short ? ` (\`${short}\`)` : ''}`;
}

function packageSection(p) {
  const out = [];
  if (!p.files.length) {
    out.push(`- ${code(p.name)}: no file changes found upstream.`);
    return out;
  }
  out.push(`- ${code(p.name)}:`);
  for (const f of p.files.slice(0, 30)) out.push(`  - ${code(f.path)} ${f.status}, +${f.added} −${f.removed}`);
  if (p.files.length > 30) out.push(`  - and ${p.files.length - 30} more files`);
  return out;
}

function findingLines(findings, max) {
  const out = [];
  const byRule = Map.groupBy(findings, (f) => f.rule);
  const rules = [...byRule.keys()].sort((a, b) => SEVERITIES.indexOf(RULES[a].severity) - SEVERITIES.indexOf(RULES[b].severity));
  for (const rule of rules) {
    const found = byRule.get(rule);
    out.push(`- ${SEVERITY_LABEL[RULES[rule].severity]}: **${RULES[rule].title}**${found.length > 1 ? ` (${found.length})` : ''}`);
    for (const f of found.slice(0, max)) {
      const where = f.file ? `${code(f.source ? `${f.source}: ${f.file}` : f.file)}${f.line ? ` line ${f.line}` : ''}` : code(f.source || 'apm.lock.yaml');
      const copies = f.copies > 0 ? ` (and ${f.copies} identical ${f.copies === 1 ? 'copy' : 'copies'})` : '';
      out.push(`  - ${where}${copies}${f.excerpt ? `: ${code(f.excerpt)}` : ''}`);
    }
    if (found.length > max) out.push(`  - and ${found.length - max} more; see the step summary`);
  }
  return out;
}

/**
 * The report as markdown. Diffs are added last and shortened first, so
 * findings are never pushed out by a long diff.
 */
export function renderReport(report, { limit = COMMENT_LIMIT, runUrl = '' } = {}) {
  const out = [COMMENT_MARKER, '### AI content review', ''];
  out.push(verdict(report), '');
  if (report.headSha) out.push(`Reviewed commit \`${report.headSha.slice(0, 7)}\`. Only what is new compared with the old version is listed.`, '');

  if (report.notChecked.length) {
    out.push('#### Not checked', '');
    for (const n of report.notChecked.slice(0, 30)) out.push(`- ${code(n.what)}: ${code(n.why)}`);
    if (report.notChecked.length > 30) out.push(`- and ${report.notChecked.length - 30} more`);
    out.push('');
  }

  out.push('#### What is being pulled in', '');
  if (report.packages.length) {
    out.push('| Skill | From | To | Files match lockfile hash | Upstream |', '|---|---|---|---|---|');
    for (const p of report.packages) {
      const hash = p.change === 'removed' ? '—' : { verified: 'yes', mismatch: '🔴 no', unknown: '⚠\uFE0F not checked' }[p.hash];
      // The link is built from a validated owner/repo and two full SHAs only.
      const base = `https://github.com/${p.repo}`;
      let link = '—';
      if (p.repo && p.newCommit && p.oldCommit && p.oldCommit !== p.newCommit) link = `[compare](${base}/compare/${p.oldCommit}...${p.newCommit})`;
      else if (p.repo && p.newCommit) link = `[files](${base}/tree/${p.newCommit})`;
      out.push(`| ${code(p.name).replace(/\|/g, '\\|')} (${p.change}) | ${refCell(p.oldRef, p.oldCommit)} | ${refCell(p.newRef, p.newCommit)} | ${hash} | ${link} |`);
    }
    out.push('', 'Files that change upstream:', '');
    for (const p of report.packages.filter((x) => x.change !== 'removed')) out.push(...packageSection(p));
    out.push('');
  }
  if (report.files.length) {
    out.push(`AI files changed in this PR: ${report.files.slice(0, 20).map((f) => code(f)).join(', ')}${report.files.length > 20 ? ` and ${report.files.length - 20} more` : ''}.`, '');
  }

  out.push('#### Findings', '');
  for (const [key, title] of CATEGORIES) {
    const found = report.findings.filter((f) => RULES[f.rule].category === key);
    if (!found.length) {
      out.push(`**${title}:** none found.`, '');
      continue;
    }
    out.push(`**${title}**`, '', ...findingLines(found, limit > COMMENT_LIMIT ? 50 : 8), '');
  }

  const footer = [
    '',
    '<sub>Automated pattern checks only: they miss wording they do not know, so "none found" is not proof that the content is safe. This comment does not approve anything; adding the approval label stays a human decision.',
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl) ? ` [Full report](${runUrl}).</sub>` : '</sub>',
  ].join('\n');

  let body = out.join('\n');
  // Findings are short and capped, but never let a comment fail on size.
  if (body.length + footer.length > limit) {
    body = `${body.slice(0, body.lastIndexOf('\n', limit - footer.length - 200))}\n\n⚠\uFE0F **Report cut off here because it is too long. The rest is not shown.**\n`;
    return `${body}${footer}\n`;
  }

  for (const p of report.packages) {
    if (!p.diff) continue;
    const open = `\n<details><summary>Incoming changes: ${p.name.replace(/[^A-Za-z0-9_-]+/g, ' ')}</summary>\n\n`;
    const cut = '\n\nCut off here; read the rest upstream.';
    const room = limit - footer.length - body.length - open.length - cut.length - 200;
    if (room < 1_000) {
      body += '\n*Some diffs are left out because the report is too long.*\n';
      break;
    }
    // defang() makes text longer, so measure the rendered block.
    let size = Math.min(p.diff.length, room);
    let rendered = block(p.diff.slice(0, size), 'diff');
    while (rendered.length > room && size > 0) {
      size = Math.floor(size * 0.8);
      rendered = block(p.diff.slice(0, size), 'diff');
    }
    body += `${open}${rendered}${size < p.diff.length ? cut : ''}\n\n</details>\n`;
  }
  return `${body}${footer}\n`;
}

/** What to say when the scan itself failed. */
export function renderFailure({ headSha = '', runUrl = '' } = {}) {
  const run = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl) ? ` See the [workflow run](${runUrl}).` : '';
  return `${COMMENT_MARKER}\n### AI content review\n\n⚠\uFE0F **Could not check.** The review failed${SHA.test(headSha) ? ` for commit \`${headSha.slice(0, 7)}\`` : ''}, so nothing about this change has been verified. Do not read this as clean.${run}\n`;
}
