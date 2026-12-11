/**
 * Every renderer HTML page must declare a Content-Security-Policy, so a new
 * window can't ship without one.
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

const RENDERER_DIR = path.join(__dirname, '..', '..', 'src', 'renderer');
const pages = readdirSync(RENDERER_DIR).filter((file) => file.endsWith('.html'));

describe('renderer Content-Security-Policy', () => {
  it('finds the renderer pages', () => {
    expect(pages).toContain('index.html');
  });

  it.each(pages)('%s declares a CSP meta tag', (file) => {
    const html = readFileSync(path.join(RENDERER_DIR, file), 'utf8');
    const policy = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html)?.[1] ?? '';
    expect(policy).toContain("default-src 'self';");
    expect(policy).toContain("script-src 'self';");
  });
});
