/** Address and token found in a pasted settings snippet, and what Jarvis may start when it names that. */
export interface AoeSnippet {
  url: string;
  token: string;
  vm?: string;
  vpn?: string;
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
  const read = (key: keyof AoeSnippet): string => {
    const value = section?.[key];
    return typeof value === 'string' ? value.trim() : '';
  };
  const [url, token, vm, vpn] = [read('url'), read('token'), read('vm'), read('vpn')];
  return url && token ? { url, token, ...(vm ? { vm } : {}), ...(vpn ? { vpn } : {}) } : null;
}
