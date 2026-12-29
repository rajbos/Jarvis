import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// The repo's own skills live in .github/skills/<name>/SKILL.md (canonical) with a
// pointer stub in .claude/skills/<name>/SKILL.md. Nothing else keeps them in sync.

const root = path.resolve(__dirname, '../..');
const canonicalDir = path.join(root, '.github', 'skills');
const stubDir = path.join(root, '.claude', 'skills');

function frontmatterField(text: string, field: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return undefined;
  const line = fm[1].split(/\r?\n/).find((l) => l.startsWith(`${field}:`));
  return line?.slice(field.length + 1).trim();
}

const skills = fs
  .readdirSync(canonicalDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(canonicalDir, d.name, 'SKILL.md')))
  .map((d) => d.name);

describe('own skill stubs mirror their .github/skills canonical copy', () => {
  it('finds at least one own skill', () => {
    expect(skills.length).toBeGreaterThan(0);
  });

  describe.each(skills)('%s', (name) => {
    const canonicalPath = path.join(canonicalDir, name, 'SKILL.md');
    const stubPath = path.join(stubDir, name, 'SKILL.md');

    it('has a .claude/skills stub', () => {
      expect(fs.existsSync(stubPath)).toBe(true);
    });

    it('has the same name and description frontmatter', () => {
      const canonical = fs.readFileSync(canonicalPath, 'utf8');
      const stub = fs.readFileSync(stubPath, 'utf8');
      expect(frontmatterField(stub, 'name')).toBe(frontmatterField(canonical, 'name'));
      expect(frontmatterField(stub, 'description')).toBe(frontmatterField(canonical, 'description'));
      expect(frontmatterField(canonical, 'name')).toBe(name);
    });

    it('links to a canonical file that exists', () => {
      const stub = fs.readFileSync(stubPath, 'utf8');
      const targets = [...stub.matchAll(/\]\(([^)]+SKILL\.md)\)/g)].map((m) => m[1]);
      expect(targets.length).toBeGreaterThan(0);
      for (const t of targets) {
        expect(path.resolve(path.dirname(stubPath), t)).toBe(canonicalPath);
      }
    });
  });
});
