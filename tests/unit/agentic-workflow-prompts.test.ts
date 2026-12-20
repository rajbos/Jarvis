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
      const ghCalls = shellBlocks(md)
        .flatMap((block) => block.split(/\r?\n/))
        .filter((line) => /^\s*gh\s+/.test(line));
      expect(ghCalls).toEqual([]);
    });
  });
});
