#!/usr/bin/env node
// Reviews the AI files a pull request brings in: the ones it changes itself,
// and the third-party skills it pulls in by changing apm.lock.yaml. Those last
// ones are not in the PR diff, so their old and new versions are fetched from
// the upstream repository and compared.
//
//   Scan:    node scripts/ai-content-review.mjs scan --base <ref> --head <ref> --out report.json [--summary <file>]
//            [--no-network skips upstream fetches and reports them as not checked]
//   Comment: node scripts/ai-content-review.mjs comment --report report.json --head-sha <sha> --out comment.md [--run-url <url>]
//            A missing or broken report becomes a "could not check" comment.
//
// Both the PR and the upstream content are untrusted. They are only ever read
// as git objects (`git show`), never checked out, imported or run. To look at
// a PR locally: git fetch origin refs/pull/<n>/head && npm run review:ai -- --head FETCH_HEAD
//
// Exit code 0 means the scan ran, whatever it found. Findings are for the
// human who reviews the PR; the gate is guard-agent-config.yml.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBaseline, RULES, scanText } from './ai-content-rules.mjs';
import { COMMENT_LIMIT, renderFailure, renderReport, SUMMARY_LIMIT, validateReport } from './ai-content-report.mjs';

// AI_CONFIG_PATHS of .github/workflows/guard-agent-config.yml (a unit test
// keeps the two equal) ...
export const GUARDED_PATHS =
  '^(AGENTS\\.md$|CLAUDE\\.md$|apm\\.yml$|apm\\.lock\\.yaml$|\\.mcp\\.json$|\\.vscode/mcp\\.json$|\\.claude/|\\.agents/|\\.github/(agents|skills|instructions|prompts|aw)/|\\.github/copilot-instructions\\.md$|\\.github/workflows/[^/]+\\.md$)';
// ... plus files agents also pick up in other places.
const EXTRA_PATHS = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$|^\.cursor(?:rules$|\/)|^\.windsurfrules$|^\.github\/(?:hooks|extensions)\//;

export const isAiPath = (p) => new RegExp(GUARDED_PATHS).test(p) || EXTRA_PATHS.test(p);

const LOCKFILE = 'apm.lock.yaml';
const MANIFEST = 'apm.yml';
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 400;
const MAX_DIFF = 200_000;
const GIT_TIMEOUT = 120_000;

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,100}$/;
const SAFE_REF = /^[A-Za-z0-9][\w.+/-]{0,100}$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// --- git -------------------------------------------------------------------

/** Runs git without a shell, on https only, ignoring the machine's own config. */
function git(dir, args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.file.allow=user', ...args], {
    cwd: dir,
    maxBuffer: 256 * 1024 * 1024,
    timeout: GIT_TIMEOUT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1' },
  });
}

/** Regular files under `dir` in a commit. Symlinks and submodules are listed apart. */
function listTree(repoDir, commit, dir) {
  const out = git(repoDir, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit, ...(dir ? ['--', `:(literal)${dir}`] : [])]).toString('utf8');
  const files = [];
  const special = [];
  for (const row of out.split('\0').filter(Boolean)) {
    const m = /^(\d+) (\w+) ([0-9a-f]+)\s+(\S+)\t([\s\S]+)$/.exec(row);
    if (!m) throw new Error('unexpected git ls-tree output');
    const [, mode, type, oid, size, file] = m;
    if (type !== 'blob' || mode === '120000') special.push({ path: file, kind: mode === '120000' ? 'symbolic link' : 'submodule' });
    else files.push({ path: file, oid, size: Number(size) });
  }
  return { files, special };
}

const readBlob = (repoDir, oid) => git(repoDir, ['cat-file', 'blob', oid]);
const isBinary = (data) => data.subarray(0, 8000).includes(0);

/**
 * Reads files as `path -> Buffer`. Anything too big or odd goes to `skip`
 * instead of being left out silently.
 */
function readFiles(repoDir, entries, skip) {
  const out = new Map();
  for (const [i, e] of entries.entries()) {
    if (i >= MAX_FILES) {
      skip(`${entries.length - MAX_FILES} more files`, `over the limit of ${MAX_FILES} files`);
      break;
    }
    if (e.size > MAX_FILE_BYTES) skip(e.path, `larger than ${MAX_FILE_BYTES / 1024} KiB`);
    else out.set(e.path, readBlob(repoDir, e.oid));
  }
  return out;
}

// --- comparing two versions of a set of files ------------------------------

/**
 * Scans `newFiles` against `oldFiles` (both `path -> Buffer`).
 * @returns {{findings: object[], files: object[]}}
 */
export function compareFiles(oldFiles, newFiles) {
  const asText = (data) => data.toString('utf8');
  const baseline = buildBaseline([...oldFiles].filter(([, d]) => !isBinary(d)).map(([p, d]) => ({ path: p, text: asText(d) })));
  const findings = [];
  const files = [];
  for (const [file, data] of [...newFiles].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const old = oldFiles.get(file);
    if (old?.equals(data)) continue;
    if (isBinary(data)) {
      files.push({ path: file, status: old ? 'changed' : 'added', added: 0, removed: 0 });
      findings.push({ rule: 'binary-file', file, line: 0, excerpt: `${data.length} bytes` });
      continue;
    }
    const newText = asText(data);
    const oldText = old && !isBinary(old) ? asText(old) : null;
    files.push({ path: file, status: old ? 'changed' : 'added', ...countLines(oldText, newText) });
    findings.push(...scanText({ path: file, text: newText, oldText, baseline }));
  }
  for (const [file, data] of oldFiles) {
    if (!newFiles.has(file)) files.push({ path: file, status: 'removed', ...countLines(isBinary(data) ? null : asText(data), null) });
  }
  return { findings, files };
}

function countLines(oldText, newText) {
  const tally = new Map();
  const lines = (t) => (t === null ? [] : t.replace(/\r/g, '').replace(/\n$/, '').split('\n'));
  for (const l of lines(oldText)) tally.set(l, (tally.get(l) ?? 0) - 1);
  for (const l of lines(newText)) tally.set(l, (tally.get(l) ?? 0) + 1);
  let added = 0;
  let removed = 0;
  for (const n of tally.values()) n > 0 ? (added += n) : (removed -= n);
  return { added, removed };
}

// --- lockfile --------------------------------------------------------------

/**
 * APM's content_hash, recomputed from upstream files keyed by their path
 * inside the package. Lockfile versions 1-3 record the first form, version 4
 * the second (microsoft/apm, src/apm_cli/utils/content_hash.py).
 */
export function contentHashes(files) {
  const legacy = createHash('sha256');
  const framed = createHash('sha256');
  const included = [...files.keys()].filter((p) => p !== '.apm-pin' && !p.split('/').some((part) => part === '.git' || part === '__pycache__'));
  for (const p of included.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const data = files.get(p);
    legacy.update(p).update(data);
    framed.update(`${p}\0`).update(createHash('sha256').update(data).digest());
  }
  return [`sha256:${legacy.digest('hex')}`, `sha256:${framed.digest('hex')}`];
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v === null || v === undefined ? '' : String(v));

/** Parses apm.lock.yaml. Throws when it is not what APM writes. */
async function parseYaml(source) {
  const { parse } = await import('yaml');
  const data = parse(source, { maxAliasCount: 0, schema: 'core' });
  if (!isObject(data)) throw new Error('not a YAML mapping');
  return data;
}

export async function parseLock(source) {
  if (source === null) return { top: {}, entries: new Map() };
  const data = await parseYaml(source);
  const entries = new Map();
  const { dependencies = [], deployments, ...top } = data;
  if (!Array.isArray(dependencies)) throw new Error('dependencies is not a list');
  for (const d of dependencies) {
    if (!isObject(d) || typeof d.repo_url !== 'string') throw new Error('a dependency has no repo_url');
    const key = `${d.repo_url}#${str(d.virtual_path)}`;
    if (entries.has(key)) throw new Error(`${key} is listed twice`);
    entries.set(key, d);
  }
  return { top, entries, deployments };
}

/** The `owner/repo[/path]#ref` entries of apm.yml. Other forms are returned as `other`. */
export async function parseManifest(source) {
  const deps = new Map();
  const other = [];
  if (source === null) return { deps, other };
  const data = await parseYaml(source);
  for (const d of data.dependencies?.apm ?? []) {
    const m = typeof d === 'string' ? /^([\w.-]+\/[\w.-]+)(?:\/([^#]+))?(?:#(.+))?$/.exec(d.trim()) : null;
    if (m) deps.set(`${m[1]}#${m[2] ?? ''}`, m[3] ?? '');
    else other.push(typeof d === 'string' ? d : JSON.stringify(d));
  }
  return { deps, other };
}

/** -1, 0 or 1 for dotted versions; null when either is not one. */
export function compareVersions(a, b) {
  const parse = (v) => /^v?(\d+(?:\.\d+)*)$/.exec(str(v))?.[1].split('.').map(Number);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** Findings that follow from the lockfile and manifest alone. */
export function checkLock({ oldLock, newLock, manifest }) {
  const findings = [];
  const changed = [];
  const add = (rule, source, excerpt) => findings.push({ rule, source, file: '', line: 0, excerpt });
  for (const [key, next] of newLock.entries) {
    const prev = oldLock.entries.get(key);
    const name = str(next.name) || key;
    const { resolved_at: _a, ...a } = prev ?? {};
    const { resolved_at: _b, ...b } = next;
    if (prev && JSON.stringify(a) === JSON.stringify(b)) continue;
    changed.push({ key, prev: prev ?? null, next });
    if (!prev) {
      const sameName = [...oldLock.entries.values()].find((e) => e.name === next.name && e.repo_url !== next.repo_url);
      if (sameName) add('source-changed', name, `${str(sameName.repo_url)} -> ${str(next.repo_url)}`);
      add('new-skill', name, `${str(next.repo_url)} ${str(next.resolved_ref)}`);
    } else {
      if (prev.resolved_commit !== next.resolved_commit && prev.resolved_ref === next.resolved_ref && !SHA.test(str(next.resolved_ref))) {
        add('tag-moved', name, `${str(next.resolved_ref)}: ${str(prev.resolved_commit).slice(0, 12)} -> ${str(next.resolved_commit).slice(0, 12)}`);
      }
      if (compareVersions(next.version, prev.version) === -1) add('version-downgrade', name, `${str(prev.version)} -> ${str(next.version)}`);
      const expected = new Set(['resolved_commit', 'resolved_ref', 'resolved_tag', 'resolved_at', 'version', 'constraint', 'content_hash', 'deployed_files', 'deployed_file_hashes']);
      for (const field of new Set([...Object.keys(prev), ...Object.keys(next)])) {
        if (!expected.has(field) && JSON.stringify(prev[field]) !== JSON.stringify(next[field])) {
          add(field === 'host' ? 'source-changed' : 'lockfile-field', name, `${field}: ${JSON.stringify(prev[field])} -> ${JSON.stringify(next[field])}`);
        }
      }
    }
    if (manifest && !manifest.deps.has(key) && (!prev || str(prev.resolved_commit) !== str(next.resolved_commit))) add('transitive-skill', name, key);
  }
  const removed = [...oldLock.entries].filter(([key]) => !newLock.entries.has(key));

  if (manifest) {
    for (const [key, ref] of manifest.deps) {
      const entry = newLock.entries.get(key);
      if (!entry) add('manifest-mismatch', key, 'in apm.yml, missing from apm.lock.yaml');
      else if (ref && ![entry.constraint, entry.resolved_ref, entry.resolved_tag, entry.resolved_commit].includes(ref)) {
        add('manifest-mismatch', key, `apm.yml pins ${ref}, apm.lock.yaml has ${str(entry.resolved_ref)}`);
      }
    }
  }

  for (const field of new Set([...Object.keys(oldLock.top), ...Object.keys(newLock.top)])) {
    const [a, b] = [oldLock.top[field], newLock.top[field]];
    if (oldLock.entries.size === 0 || JSON.stringify(a) === JSON.stringify(b)) continue;
    if (field === 'generated_at') continue;
    if (field === 'apm_version' && compareVersions(b, a) === -1) {
      add('apm-version-downgrade', LOCKFILE, `apm_version ${str(a)} -> ${str(b)}. Normal when Dependabot wrote the file: it uses its own, older APM.`);
    } else if (field !== 'apm_version') add(/^mcp/.test(field) ? 'new-mcp-server' : 'lockfile-field', LOCKFILE, `${field}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  }
  return { findings, changed, removed };
}

/**
 * Compares the installed-file hashes of one lockfile entry with the upstream
 * files of its old and new version.
 */
export function checkDeployedHashes({ name, entry, oldFiles, newFiles }) {
  const hashesOf = (files) => new Set([...files.values()].map((d) => sha256(Buffer.from(d.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))));
  const newHashes = hashesOf(newFiles);
  const oldHashes = hashesOf(oldFiles);
  const recorded = Object.entries(isObject(entry.deployed_file_hashes) ? entry.deployed_file_hashes : {}).map(([p, h]) => [p, str(h).replace(/^sha256:/, '')]);
  const findings = [];
  const unknown = recorded.filter(([, h]) => !newHashes.has(h) && !oldHashes.has(h));
  for (const [p] of unknown) findings.push({ rule: 'deployed-hash-unknown', source: name, file: p, line: 0, excerpt: '' });
  const stale = recorded.filter(([, h]) => !newHashes.has(h) && oldHashes.has(h));
  const installed = new Set(recorded.map(([, h]) => h));
  const missing = [...newHashes].filter((h) => !installed.has(h) && !oldHashes.has(h)).length;
  // A whole-repository package also has files that are never installed (README, LICENSE).
  if (stale.length || (missing && recorded.length && entry.virtual_path && oldFiles.size)) {
    findings.push({
      rule: 'installed-files-stale',
      source: name,
      file: '',
      line: 0,
      excerpt: `${stale.length} installed file(s) still old, ${missing} new version(s) not installed. Normal for Dependabot, which only runs "apm lock": agents keep the old files until "apm install" is run.`,
    });
  }
  return findings;
}

// --- upstream --------------------------------------------------------------

/** Fetches upstream commits into a bare scratch repository. */
class Upstream {
  #dir = null;
  #fetched = new Map();

  async #init() {
    if (!this.#dir) {
      this.#dir = await mkdtemp(path.join(os.tmpdir(), 'ai-content-'));
      git(this.#dir, ['init', '-q', '--bare', '.']);
    }
    return this.#dir;
  }

  /** @returns {Promise<{dir: string, files: Map<string, Buffer>, special: object[]}>} files by path inside the package */
  async package(repo, commit, dir, skip) {
    if (!REPO.test(repo)) throw new Error('repository name is not a plain owner/name');
    if (!SHA.test(commit)) throw new Error('locked commit is not a full SHA');
    if (/(^|\/)\.\.(\/|$)|^\//.test(dir)) throw new Error('path leaves the repository');
    const repoDir = await this.#init();
    const id = `${repo}@${commit}`;
    if (!this.#fetched.has(id)) {
      try {
        git(repoDir, ['fetch', '-q', '--depth', '1', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', `https://github.com/${repo}`, commit]);
        this.#fetched.set(id, null);
      } catch {
        this.#fetched.set(id, new Error(`could not fetch commit ${commit.slice(0, 12)}`));
      }
    }
    const failed = this.#fetched.get(id);
    if (failed) throw failed;
    const { files: entries, special } = listTree(repoDir, commit, dir);
    if (!entries.length) throw new Error(`no files at ${dir || 'the repository root'} in ${commit.slice(0, 12)}`);
    const strip = (p) => (dir ? (p === dir ? path.posix.basename(p) : p.slice(dir.length + 1)) : p);
    let complete = true;
    const read = readFiles(repoDir, entries, (what, why) => {
      complete = false;
      skip(`${repo} ${what}`, why);
    });
    return { files: new Map([...read].map(([p, d]) => [strip(p), d])), special: special.map((s) => ({ ...s, path: strip(s.path) })), complete };
  }

  diff(oldCommit, newCommit, dir) {
    const empty = git(this.#dir, ['mktree', '--missing']).toString().trim(); // stdin is empty: the empty tree
    const out = git(this.#dir, ['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', oldCommit || empty, newCommit, ...(dir ? ['--', `:(literal)${dir}`] : [])]);
    return out.toString('utf8').slice(0, MAX_DIFF);
  }

  /** The commit a tag points at now, or null when there is no such tag. */
  async tagCommit(repo, tag) {
    if (!REPO.test(repo) || !SAFE_REF.test(tag)) throw new Error('unusual repository or tag name');
    const dir = await this.#init();
    const rows = git(dir, ['ls-remote', `https://github.com/${repo}`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).toString().trim().split('\n').filter(Boolean);
    const parsed = rows.map((r) => r.split('\t'));
    return (parsed.find(([, ref]) => ref === `refs/tags/${tag}^{}`) ?? parsed.find(([, ref]) => ref === `refs/tags/${tag}`))?.[0] ?? null;
  }

  /**
   * Whether a commit is on the default branch. GitHub also serves commits of
   * forks under the parent's name, so being fetchable proves nothing.
   */
  async onDefaultBranch(repo, commit) {
    const api = async (url) => {
      const token = process.env.GITHUB_TOKEN;
      const res = await fetch(`https://api.github.com/repos/${repo}${url}`, {
        headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
      return res.json();
    };
    const { default_branch: branch } = await api('');
    const { status } = await api(`/compare/${encodeURIComponent(branch)}...${commit}`);
    return status === 'behind' || status === 'identical';
  }

  async close() {
    if (this.#dir) await rm(this.#dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/** Reviews one changed lockfile entry. */
async function reviewPackage({ prev, next }, upstream, report) {
  const name = str(next.name) || str(next.repo_url);
  const skip = (what, why) => report.notChecked.push({ what, why });
  const add = (f) => report.findings.push({ source: name, ...f });
  const repo = str(next.repo_url);
  const dir = str(next.virtual_path);
  const pkg = {
    name, repo, path: dir, change: prev ? 'updated' : 'added',
    oldRef: str(prev?.resolved_ref), newRef: str(next.resolved_ref), oldCommit: str(prev?.resolved_commit), newCommit: str(next.resolved_commit),
    hash: 'unknown', files: [], diff: '',
  };
  report.packages.push(pkg);
  if (str(next.host) !== 'github.com') return skip(name, 'not hosted on github.com');
  if (!upstream) return skip(name, 'network access is off');

  let current;
  try {
    current = await upstream.package(repo, pkg.newCommit, dir, skip);
  } catch (err) {
    return skip(`${name} (new version)`, err.message);
  }
  let previous = { files: new Map() };
  let diffFrom = '';
  if (prev) {
    try {
      previous = await upstream.package(str(prev.repo_url), pkg.oldCommit, str(prev.virtual_path), skip);
      diffFrom = pkg.oldCommit;
    } catch (err) {
      skip(`${name} (old version; everything is treated as new)`, err.message);
    }
  }

  const { findings, files } = compareFiles(previous.files, current.files);
  pkg.files = files;
  findings.forEach(add);
  for (const s of current.special) skip(`${name}: ${s.path}`, `${s.kind}, not followed`);
  pkg.diff = upstream.diff(diffFrom, pkg.newCommit, dir);

  if (!current.complete || !next.content_hash) {
    skip(`${name} content_hash`, next.content_hash ? 'not all upstream files could be read' : 'the lockfile has none');
  } else if (contentHashes(current.files).includes(str(next.content_hash))) pkg.hash = 'verified';
  else if (dir) {
    pkg.hash = 'mismatch';
    add({ rule: 'content-hash-mismatch', file: '', line: 0, excerpt: str(next.content_hash) });
  } else {
    // For whole repositories APM can add files of its own before hashing.
    skip(`${name} content_hash`, 'could not be reproduced for a whole-repository package');
  }
  report.findings.push(...checkDeployedHashes({ name, entry: next, oldFiles: previous.files, newFiles: current.files }));

  try {
    if (next.resolved_tag) {
      const commit = await upstream.tagCommit(repo, str(next.resolved_tag));
      if (commit !== pkg.newCommit) add({ rule: 'tag-mismatch', file: '', line: 0, excerpt: `${str(next.resolved_tag)} is ${commit ?? 'not a tag upstream'}, locked is ${pkg.newCommit}` });
    } else if (!(await upstream.onDefaultBranch(repo, pkg.newCommit))) add({ rule: 'unreachable-commit', file: '', line: 0, excerpt: pkg.newCommit });
  } catch (err) {
    skip(`${name}: origin of the locked commit`, err.message.split('\n')[0]);
  }
}

// --- the review --------------------------------------------------------------

/** Same finding in mirrored files (.claude/skills and .agents/skills): keep one. */
export function mergeCopies(findings) {
  const merged = new Map();
  for (const f of findings) {
    const key = JSON.stringify([f.rule, f.line, f.excerpt, path.posix.basename(f.file ?? ''), f.line ? '' : f.file, f.line ? '' : f.source]);
    const seen = merged.get(key);
    if (seen) seen.copies += 1;
    else merged.set(key, { copies: 0, ...f });
  }
  const order = ['high', 'medium', 'low'];
  return [...merged.values()].sort((a, b) => order.indexOf(RULES[a.rule].severity) - order.indexOf(RULES[b.rule].severity));
}

export async function review({ repoDir, base, head, network = true }) {
  const report = { schema: 1, headSha: '', files: [], packages: [], findings: [], notChecked: [] };
  const skip = (what, why) => report.notChecked.push({ what, why });
  const commitOf = (ref) => {
    if (ref.startsWith('-')) throw new Error(`not a commit: ${ref}`);
    return git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).toString().trim();
  };
  const headSha = commitOf(head);
  const baseSha = git(repoDir, ['merge-base', commitOf(base), headSha]).toString().trim();
  report.headSha = headSha;

  const changed = git(repoDir, ['diff', '--name-only', '-z', '--no-renames', baseSha, headSha]).toString('utf8').split('\0').filter(Boolean);
  report.files = changed.filter(isAiPath);
  if (!report.files.length) return report;

  // 1. Files the PR changes itself. The lockfile gets its own checks below.
  const pick = (commit) => {
    const { files, special } = listTree(repoDir, commit, '');
    const wanted = new Set(report.files);
    return { entries: files.filter((f) => wanted.has(f.path)), special: special.filter((s) => wanted.has(s.path)), all: files };
  };
  const oldTree = pick(baseSha);
  const newTree = pick(headSha);
  for (const s of newTree.special) skip(s.path, `${s.kind}, not followed`);
  const oldFiles = readFiles(repoDir, oldTree.entries, () => {});
  const newFiles = readFiles(repoDir, newTree.entries, skip);
  const withoutLock = (files) => new Map([...files].filter(([p]) => p !== LOCKFILE));
  report.findings.push(...compareFiles(withoutLock(oldFiles), withoutLock(newFiles)).findings);

  // 2. The lockfile, and the upstream skills it pulls in.
  const textAt = (tree, file) => {
    const entry = tree.all.find((f) => f.path === file);
    return entry ? readBlob(repoDir, entry.oid).toString('utf8') : null;
  };
  let newLock = null;
  try {
    newLock = await parseLock(textAt(newTree, LOCKFILE));
    if (report.files.includes(LOCKFILE) || report.files.includes(MANIFEST)) {
      const oldLock = await parseLock(textAt(oldTree, LOCKFILE));
      const manifest = await parseManifest(textAt(newTree, MANIFEST));
      for (const o of manifest.other) skip(`${MANIFEST}: ${o}`, 'entry form this check does not know');
      const result = checkLock({ oldLock, newLock, manifest });
      report.findings.push(...result.findings);
      const upstream = network ? new Upstream() : null;
      try {
        for (const c of result.changed) await reviewPackage(c, upstream, report);
      } finally {
        await upstream?.close();
      }
      for (const [, e] of result.removed) {
        report.packages.push({ name: str(e.name), repo: str(e.repo_url), path: str(e.virtual_path), change: 'removed', oldRef: str(e.resolved_ref), newRef: '', oldCommit: str(e.resolved_commit), newCommit: '', hash: 'unknown', files: [], diff: '' });
      }
    }
  } catch (err) {
    skip(`${LOCKFILE} / ${MANIFEST}`, `could not be read: ${err.message.split('\n')[0]}`);
  }

  // 3. Installed files must be the ones the lockfile records.
  if (newLock) {
    const recorded = new Map();
    for (const e of newLock.entries.values()) {
      for (const [p, h] of Object.entries(isObject(e.deployed_file_hashes) ? e.deployed_file_hashes : {})) recorded.set(p, { name: str(e.name), hash: str(h).replace(/^sha256:/, '') });
    }
    const lockChanged = report.files.includes(LOCKFILE);
    const tree = new Map(newTree.all.map((f) => [f.path, f]));
    for (const [p, { name, hash }] of recorded) {
      if (!lockChanged && !report.files.includes(p)) continue;
      const entry = tree.get(p);
      const actual = entry ? sha256(Buffer.from(readBlob(repoDir, entry.oid).toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) : null;
      if (actual !== hash) report.findings.push({ rule: 'installed-file-mismatch', source: name, file: p, line: 0, excerpt: actual ? '' : 'file is missing' });
    }
  }

  report.findings = mergeCopies(report.findings);
  return report;
}

// --- command line ------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument: ${argv[i]}`);
    const key = argv[i].slice(2);
    if (key === 'no-network') args[key] = true;
    else if (argv[i + 1] === undefined) throw new Error(`missing value for --${key}`);
    else args[key] = argv[++i];
  }
  return args;
}

async function main([command, ...rest]) {
  const args = parseArgs(rest);
  if (command === 'scan') {
    const report = await review({ repoDir: args.repo ?? process.cwd(), base: args.base ?? 'origin/main', head: args.head ?? 'HEAD', network: !args['no-network'] });
    if (args.out) await writeFile(args.out, JSON.stringify(report));
    const markdown = report.files.length ? renderReport(validateReport(report), { limit: SUMMARY_LIMIT }) : 'No AI files changed; nothing to review.\n';
    if (args.summary) await appendFile(args.summary, markdown);
    else console.log(markdown);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `relevant=${report.files.length > 0}\n`);
  } else if (command === 'comment') {
    const options = { headSha: args['head-sha'], runUrl: args['run-url'] };
    let body;
    try {
      const report = validateReport(JSON.parse(await readFile(args.report, 'utf8')));
      if (report.headSha !== args['head-sha']) throw new Error('the report is about another commit');
      body = renderReport(report, { limit: COMMENT_LIMIT, runUrl: args['run-url'] });
    } catch (err) {
      console.error(`No usable report: ${err.message}`);
      body = renderFailure(options);
    }
    await writeFile(args.out, body);
  } else throw new Error('usage: ai-content-review.mjs scan|comment [options]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
