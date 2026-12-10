#!/usr/bin/env node
// Turns the report.json written by screenshot-diff.mjs into the PR comment
// that shows | Name | Before | After | Diff | for every view a PR changed.
// Used by the pr-screenshots-comment workflow:
//
//   node scripts/screenshot-comment.mjs --report <report.json> --images <artifact dir>
//     --head-sha <sha> [--run-url <url>] --out-dir <dir>
//
// --images holds before/, after/ and diff/ subfolders. --out-dir receives:
//   before|after|diff/<name>.png  the validated images the comment shows
//   attachments.txt               those paths, one per line, for
//                                 `gh pr comment --attach` (run from --out-dir)
//   comment.md                    the comment, referencing the images by path;
//                                 gh rewrites the paths to the uploaded assets
//   comment-plain.md              the same comment without images, for when they
//                                 cannot be uploaded
//
// This runs in a privileged workflow on a report that came out of an untrusted
// PR run, so every entry is validated: names must match SAFE_NAME, statuses
// come from a fixed list, counts must be numbers and an image is only used when
// it is a real PNG under MAX_IMAGE_BYTES. Nothing from the report reaches the
// markdown unescaped.
//
// Prints `changes=true|false` and `attachments=<count>` to $GITHUB_OUTPUT (when
// set) so the workflow can skip commenting on PRs that do not change any view.

import { appendFile, copyFile, lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMMENT_MARKER = '<!-- jarvis-view-screenshots -->';

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATUSES = ['changed', 'added', 'removed', 'unchanged'];
const MAX_ENTRIES = 200;
/** gh attaches at most this many files per comment. */
export const MAX_ATTACHMENTS = 50;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KINDS = ['before', 'after', 'diff'];

/** Drops every entry that does not look exactly like screenshot-diff.mjs output. */
export function validateReport(raw) {
  if (!Array.isArray(raw)) throw new Error('report.json must be an array');
  const seen = new Set();
  const entries = [];
  for (const item of raw.slice(0, MAX_ENTRIES)) {
    if (!item || typeof item !== 'object') continue;
    const { name, status, diffPixels, totalPixels } = item;
    if (typeof name !== 'string' || !SAFE_NAME.test(name) || seen.has(name)) continue;
    if (!STATUSES.includes(status)) continue;
    const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
    seen.add(name);
    entries.push({ name, status, diffPixels: count(diffPixels), totalPixels: count(totalPixels) });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function percent(entry) {
  if (!entry.totalPixels) return '';
  const pct = (entry.diffPixels / entry.totalPixels) * 100;
  return pct < 0.01 ? '<0.01%' : `${pct.toFixed(2)}%`;
}

/**
 * Builds the comment body.
 * @param {object} opts
 * @param {Array} opts.report validated report entries
 * @param {(kind: 'before'|'after'|'diff', name: string) => boolean} opts.hasImage
 * @param {string} opts.headSha the PR commit the "after" images were rendered from
 * @param {boolean} [opts.plain] leave the images out and say so
 * @param {string} [opts.runUrl] link to the workflow run with the full artifact
 */
export function buildComment({ report, hasImage, headSha, runUrl, plain = false }) {
  const img = (kind, name) => (hasImage(kind, name) ? `![${name} ${kind}](${kind}/${name}.png)` : '—');
  const label = (entry) =>
    entry.status === 'changed' ? `**${entry.name}**<br>${percent(entry)} changed` : `**${entry.name}**<br>${entry.status}`;

  const visible = report.filter((e) => e.status !== 'unchanged');
  const unchanged = report.filter((e) => e.status === 'unchanged');
  const sha = /^[0-9a-f]{7,40}$/.test(headSha) ? headSha.slice(0, 7) : 'unknown';
  const lines = [COMMENT_MARKER, '### View screenshots', ''];

  if (visible.length === 0) {
    lines.push(`No visual changes in the ${report.length} rendered views at \`${sha}\`.`);
  } else {
    const counts = STATUSES.filter((s) => s !== 'unchanged')
      .map((s) => [s, visible.filter((e) => e.status === s).length])
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`);
    lines.push(`${counts.join(', ')} of ${report.length} views at \`${sha}\`, rendered headless from the synthetic view fixtures.`, '');
    if (plain) {
      lines.push('> [!NOTE]', '> The images could not be attached here; download them from the workflow run artifact.', '');
      for (const entry of visible) lines.push(`- ${label(entry).replace('<br>', ': ')}`);
    } else {
      lines.push('| Name | Before | After | Diff |', '|------|--------|-------|------|');
      for (const entry of visible) {
        lines.push(`| ${label(entry)} | ${img('before', entry.name)} | ${img('after', entry.name)} | ${img('diff', entry.name)} |`);
      }
    }
  }

  if (unchanged.length > 0) {
    lines.push('', `<details><summary>${unchanged.length} unchanged</summary>`, '', unchanged.map((e) => `\`${e.name}\``).join(', '), '', '</details>');
  }
  lines.push('');
  lines.push(
    runUrl && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(\/attempts\/\d+)?$/.test(runUrl)
      ? `<sub>Magenta pixels in the diff changed. Full-size images are in the [workflow run](${runUrl}) artifact. Run \`npm run screenshots\` to render them locally.</sub>`
      : '<sub>Magenta pixels in the diff changed. Run `npm run screenshots` to render them locally.</sub>',
  );
  return { body: `${lines.join('\n')}\n`, hasChanges: visible.length > 0 };
}

function parseArgs(argv) {
  const keys = ['report', 'images', 'head-sha', 'run-url', 'out-dir'];
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!keys.includes(key) || argv[i + 1] === undefined) throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    args[key] = argv[i + 1];
  }
  const required = ['report', 'images', 'head-sha', 'out-dir'];
  for (const key of required) {
    if (!args[key]) throw new Error(`missing --${key}`);
  }
  return args;
}

/** True when `file` is a regular file of at most MAX_IMAGE_BYTES that starts with the PNG signature. */
export async function isPng(file) {
  let info;
  try {
    info = await lstat(file);
  } catch {
    return false;
  }
  if (!info.isFile() || info.size > MAX_IMAGE_BYTES || info.size < PNG_SIGNATURE.length) return false;
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(PNG_SIGNATURE.length);
    await handle.read(head, 0, head.length, 0);
    return head.equals(PNG_SIGNATURE);
  } finally {
    await handle.close();
  }
}

/**
 * Copies the before / after / diff PNGs of every non-unchanged entry from
 * `images` to `outDir`. A view is left out as a whole once its images would
 * exceed `max`. Returns the `<kind>/<name>` keys copied, in comment order.
 */
export async function collectImages(report, images, outDir, max = MAX_ATTACHMENTS) {
  const collected = new Set();
  for (const entry of report) {
    if (entry.status === 'unchanged') continue;
    const kinds = [];
    for (const kind of KINDS) {
      if (await isPng(path.join(images, kind, `${entry.name}.png`))) kinds.push(kind);
    }
    if (collected.size + kinds.length > max) continue;
    for (const kind of kinds) {
      await mkdir(path.join(outDir, kind), { recursive: true });
      await copyFile(path.join(images, kind, `${entry.name}.png`), path.join(outDir, kind, `${entry.name}.png`));
      collected.add(`${kind}/${entry.name}`);
    }
  }
  return collected;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const report = validateReport(JSON.parse(await readFile(args.report, 'utf8')));
    const outDir = args['out-dir'];
    await mkdir(outDir, { recursive: true });
    const collected = await collectImages(report, args.images, outDir);
    const options = {
      report,
      hasImage: (kind, name) => collected.has(`${kind}/${name}`),
      headSha: args['head-sha'],
      runUrl: args['run-url'],
    };
    const { body, hasChanges } = buildComment(options);
    await writeFile(path.join(outDir, 'comment.md'), body);
    await writeFile(path.join(outDir, 'comment-plain.md'), buildComment({ ...options, plain: true }).body);
    await writeFile(path.join(outDir, 'attachments.txt'), [...collected].map((key) => `${key}.png\n`).join(''));
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `changes=${hasChanges}\nattachments=${collected.size}\n`);
    }
    console.log(body);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
