/** Address and token found in a pasted settings snippet. */
export interface AoeSnippet {
  url: string;
  token: string;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Reads `"agentOfEmpires": { "url": "…", "token": "…" }` as it is meant for
 * config.json: with or without outer braces, a trailing comma, or only the inner
 * object. Null for anything else, such as a plain address or token.
 */
export function parseAoeSnippet(text: string): AoeSnippet | null {
  const trimmed = text.trim().replace(/,$/, '');
  const outer = parseObject(trimmed) ?? parseObject(`{${trimmed}}`);
  const section = (outer?.agentOfEmpires ?? outer) as Record<string, unknown> | null;
  const url = typeof section?.url === 'string' ? section.url.trim() : '';
  const token = typeof section?.token === 'string' ? section.token.trim() : '';
  return url && token ? { url, token } : null;
}
