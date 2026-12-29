import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CORRUPT_COPY_COUNT, pruneCorruptCopies } from '../../src/storage/db-recovery';

describe('pruneCorruptCopies', () => {
  let dir: string;
  let dbFile: string;
  const stamp = (n: number): string => `2026-01-0${n}T00-00-00-000Z`;
  const left = (): string[] => fs.readdirSync(dir).sort();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-corrupt-'));
    dbFile = path.join(dir, 'jarvis.db');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps only the newest copies and leaves other files alone', () => {
    fs.writeFileSync(dbFile, 'x');
    fs.writeFileSync(`${dbFile}.bak.1`, 'x');
    for (let i = 1; i <= 6; i++) fs.writeFileSync(`${dbFile}.corrupt-${stamp(i)}`, 'x');
    const removed = pruneCorruptCopies(dbFile);
    expect(removed).toHaveLength(6 - CORRUPT_COPY_COUNT);
    expect(left()).toEqual([
      'jarvis.db',
      'jarvis.db.bak.1',
      ...[4, 5, 6].map((i) => `jarvis.db.corrupt-${stamp(i)}`),
    ]);
  });

  it('does nothing at or below the cap', () => {
    for (let i = 1; i <= CORRUPT_COPY_COUNT; i++) fs.writeFileSync(`${dbFile}.corrupt-${stamp(i)}`, 'x');
    expect(pruneCorruptCopies(dbFile)).toEqual([]);
    expect(left()).toHaveLength(CORRUPT_COPY_COUNT);
  });

  it('honours a custom keep value and does not throw for a missing folder', () => {
    for (let i = 1; i <= 3; i++) fs.writeFileSync(`${dbFile}.corrupt-${stamp(i)}`, 'x');
    pruneCorruptCopies(dbFile, 1);
    expect(left()).toEqual([`jarvis.db.corrupt-${stamp(3)}`]);
    expect(pruneCorruptCopies(path.join(dir, 'nope', 'jarvis.db'))).toEqual([]);
  });
});
