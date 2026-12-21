/**
 * Drift checks between the gh-aw (GitHub Agentic Workflows) prompts in
 * `.github/workflows/*.md` and the `.lock.yml` files compiled from them.
 *
 * The prompt is prose plus shell snippets that the agent follows literally, so
 * a path or command that doesn't match the compiled workflow fails quietly:
 * a wrong cache-memory path reads an empty directory instead of the restored
 * history, and a `gh` call fails because the agent's shell has no GH_TOKEN.
 * See issue #677.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';

const WORKFLOWS_DIR = join(__dirname, '..', '..', '.github', 'workflows');

const prompts = readdirSync(WORKFLOWS_DIR)
  .filter((f) => f.endsWith('.md'))
  .filter((f) => existsSync(join(WORKFLOWS_DIR, f.replace(/\.md$/, '.lock.yml'))));

/** Cache-memory directories the compiled workflow actually mounts. */
function mountedCacheDirs(lock: string): Set<string> {
  const dirs = new Set<string>();
  for (const m of lock.matchAll(/GH_AW_CACHE_DIR:\s*(\/tmp\/gh-aw\/cache-memory[^\s'"]*)/g)) {
    dirs.add(m[1].replace(/\/+$/, ''));
  }
  return dirs;
}

/** The contents of every ```bash / ```sh fenced block in a markdown prompt. */
function shellBlocks(md: string): string[] {
  return [...md.matchAll(/```(?:bash|sh|shell)\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
}

/**
 * A `gh` invocation in a command position: at the start of a line, after a
 * command separator (`;`, `&&`, `||`, `|`, `&`), opening a subshell, group or
 * command substitution (`(`, `{`, `$(`, a backtick), or after a shell keyword
 * that starts a command (`if`, `then`, `else`, `elif`, `do`, `while`, `until`,
 * `!`). `gh-aw` paths and words like `ghost` don't match.
 */
const GH_COMMAND = /(?:^|[;&|({`]|\$\(|\b(?:if|then|else|elif|do|while|until)\s|!\s)\s*gh(?=\s|$)/m;

/** Lines in the markdown's shell blocks that run the gh CLI. */
function ghCommandLines(md: string): string[] {
  return shellBlocks(md)
    .flatMap((block) => block.split(/\r?\n/))
    .filter((line) => GH_COMMAND.test(line));
}

describe('gh-aw workflow prompts match their compiled lock files', () => {
  it('finds at least one compiled prompt to check', () => {
    expect(prompts.length).toBeGreaterThan(0);
  });

  describe.each(prompts)('%s', (file) => {
    const md = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
    const lock = readFileSync(join(WORKFLOWS_DIR, file.replace(/\.md$/, '.lock.yml')), 'utf8');

    it('only references cache-memory paths the lock file mounts', () => {
      const mounted = mountedCacheDirs(lock);
      const referenced = [...md.matchAll(/\/tmp\/gh-aw\/cache-memory[^\s`'")]*/g)].map((m) => m[0]);
      const unmounted = referenced.filter(
        (p) => ![...mounted].some((dir) => p === dir || p.startsWith(`${dir}/`)),
      );
      expect(unmounted, `mounted: ${[...mounted].join(', ') || '(none)'}`).toEqual([]);
    });

    it('does not tell the agent to run the gh CLI (its shell has no GH_TOKEN)', () => {
      expect(ghCommandLines(md)).toEqual([]);
    });
  });
});

describe('ghCommandLines', () => {
  const fence = (body: string) => '```bash\n' + body + '\n```\n';

  it.each([
    ['at the start of a line', 'gh issue list --repo x'],
    ['indented, as a continuation', '  gh issue view 1'],
    ['inside a command substitution', 'ISSUES=$(gh issue list --json number)'],
    ['inside backticks', 'N=`gh issue list | wc -l`'],
    ['as an if condition', 'if gh issue view 123; then echo ok; fi'],
    ['after a negated condition', 'if ! gh auth status; then exit 1; fi'],
    ['after then', 'if true; then gh issue comment 1 --body x; fi'],
    ['after &&', 'cd repo && gh pr list'],
    ['after ||', 'false || gh api /user'],
    ['after a pipe', 'echo 1 | gh issue comment 1 --body-file -'],
    ['after a semicolon', 'echo start; gh issue list'],
    ['in a subshell', '(gh issue list)'],
    ['in a loop body', 'for i in 1 2; do gh issue view "$i"; done'],
  ])('catches gh %s', (_label, line) => {
    expect(ghCommandLines(fence(line))).toEqual([line]);
  });

  it.each([
    ['a gh-aw path', 'mkdir -p /tmp/gh-aw/agent'],
    ['a word that starts with gh', 'echo ghost'],
    ['gh only as an argument', 'echo "use the gh CLI"'],
  ])('ignores %s', (_label, line) => {
    expect(ghCommandLines(fence(line))).toEqual([]);
  });

  it('ignores gh outside shell blocks', () => {
    expect(ghCommandLines('Do not run `gh issue list` here.\n' + fence('echo ok'))).toEqual([]);
  });
});
