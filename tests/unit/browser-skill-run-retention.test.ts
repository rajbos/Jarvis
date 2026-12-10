/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Browser skill run retention — row cap per skill, stored payload cap, and the
 * startup cleanup of history recorded before the caps existed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/plugins/browser-companion/server', () => ({
  getBridgeStatus: vi.fn().mockReturnValue({ running: true, port: 35789, connectedClients: 1 }),
  sendCommand: vi.fn(),
}));

import {
  MAX_RUNS_PER_SKILL,
  MAX_STORED_DATA_CHARS,
  capStoredJson,
  cleanUpRunHistory,
} from '../../src/plugins/browser-companion/run-retention';
import { runSkill } from '../../src/plugins/browser-companion/skill-runner';
import { sendCommand } from '../../src/plugins/browser-companion/server';
import { saveDatabase } from '../../src/storage/database';

describe('browser skill run retention', () => {
  let db: SqlJsDatabase;

  const scalar = (sql: string) => db.exec(sql)[0].values[0][0];
  const count = (where: string) => scalar(`SELECT COUNT(*) FROM browser_skill_runs WHERE ${where}`);

  function addRuns(skillId: number, n: number, data: string | null = null): void {
    for (let i = 0; i < n; i++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString().slice(0, 19).replace('T', ' ');
      db.run(
        `INSERT INTO browser_skill_runs (skill_id, status, started_at, extracted_data) VALUES (?, 'completed', ?, ?)`,
        [skillId, at, data],
      );
    }
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(sendCommand).mockResolvedValue({ id: 'c', ok: true, data: { steps: [] } });
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
    for (const name of ['A', 'B'])
      db.run(`INSERT INTO browser_skills (name, start_url, instructions) VALUES (?, 'https://example.invalid', 'wait 1')`, [name]);
  });

  afterEach(() => db.close());

  describe('capStoredJson', () => {
    it('leaves JSON up to the cap untouched', () => {
      const json = JSON.stringify('x'.repeat(MAX_STORED_DATA_CHARS - 2));
      expect(capStoredJson(json)).toBe(json);
    });

    it('turns larger JSON into valid, marked JSON within the cap, even when it needs heavy escaping', () => {
      const json = JSON.stringify(['"\\😀\n'.repeat(MAX_STORED_DATA_CHARS)]);
      const stored = capStoredJson(json);
      expect(stored.length).toBeLessThanOrEqual(MAX_STORED_DATA_CHARS);
      const parsed = JSON.parse(stored);
      expect(parsed).toMatchObject({ truncated: true, originalLength: json.length });
      expect(json.startsWith(parsed.preview.replace('… [truncated]', ''))).toBe(true);
      expect(parsed.preview).toContain('[truncated]');
    });
  });

  describe('runSkill', () => {
    it('prunes only its own skill to the cap and keeps the newest run', async () => {
      addRuns(1, MAX_RUNS_PER_SKILL + 10);
      addRuns(2, MAX_RUNS_PER_SKILL + 10);
      const result = await runSkill(db, 1);
      expect(result.ok).toBe(true);
      expect(count('skill_id = 1')).toBe(MAX_RUNS_PER_SKILL);
      expect(count('skill_id = 2')).toBe(MAX_RUNS_PER_SKILL + 10);
      expect(count(`id = ${result.runId} AND status = 'completed'`)).toBe(1);
      expect(scalar('SELECT MIN(started_at) FROM browser_skill_runs WHERE skill_id = 1')).toBe('2026-01-01 00:11:00');
    });

    it('prunes after a failed run too', async () => {
      addRuns(1, MAX_RUNS_PER_SKILL + 10);
      vi.mocked(sendCommand).mockResolvedValue({ id: 'c', ok: false, error: 'nope' });
      const result = await runSkill(db, 1);
      expect(result.ok).toBe(false);
      expect(count('skill_id = 1')).toBe(MAX_RUNS_PER_SKILL);
      expect(count(`id = ${result.runId} AND status = 'failed'`)).toBe(1);
    });

    it('stores a truncated payload but returns the full one', async () => {
      const data = { text: 'x'.repeat(MAX_STORED_DATA_CHARS * 2) };
      vi.mocked(sendCommand).mockResolvedValue({ id: 'c', ok: true, data });
      const result = await runSkill(db, 1);
      expect(result.data).toEqual(data);
      const stored = scalar(`SELECT extracted_data FROM browser_skill_runs WHERE id = ${result.runId}`) as string;
      expect(stored.length).toBeLessThanOrEqual(MAX_STORED_DATA_CHARS);
      expect(JSON.parse(stored).truncated).toBe(true);
    });
  });

  describe('cleanUpRunHistory', () => {
    it('prunes every skill, keeping each newest run and all running rows', () => {
      db.run(`INSERT INTO browser_skill_runs (skill_id, status, started_at) VALUES (1, 'running', '2020-01-01 00:00:00')`);
      addRuns(1, MAX_RUNS_PER_SKILL + 5);
      addRuns(2, MAX_RUNS_PER_SKILL + 5);
      const newest = scalar('SELECT MAX(started_at) FROM browser_skill_runs');
      cleanUpRunHistory(db);
      expect(count('skill_id = 1')).toBe(MAX_RUNS_PER_SKILL + 1);
      expect(count("skill_id = 1 AND status = 'running'")).toBe(1);
      expect(count('skill_id = 2')).toBe(MAX_RUNS_PER_SKILL);
      for (const id of [1, 2])
        expect(scalar(`SELECT MAX(started_at) FROM browser_skill_runs WHERE skill_id = ${id}`)).toBe(newest);
    });

    it('removes runs of deleted skills', () => {
      addRuns(2, 3);
      db.run('DELETE FROM browser_skills WHERE id = 2');
      cleanUpRunHistory(db);
      expect(count('skill_id = 2')).toBe(0);
    });

    it('truncates oversized payloads and shrinks the exported database', () => {
      addRuns(1, MAX_RUNS_PER_SKILL + 5, JSON.stringify('x'.repeat(MAX_STORED_DATA_CHARS * 5)));
      const before = db.export().length;
      cleanUpRunHistory(db);
      expect(count(`length(extracted_data) > ${MAX_STORED_DATA_CHARS}`)).toBe(0);
      expect(count("json_extract(extracted_data, '$.truncated') = 1")).toBe(MAX_RUNS_PER_SKILL);
      expect(db.export().length).toBeLessThan(before / 4);
      expect(saveDatabase).toHaveBeenCalled();
    });

    it('does not save when there is nothing to clean up', () => {
      addRuns(1, 3, '{"a":1}');
      cleanUpRunHistory(db);
      expect(count('1 = 1')).toBe(3);
      expect(saveDatabase).not.toHaveBeenCalled();
    });
  });
});
