// ── Review comments since the last push ───────────────────────────────────────
// Counts the inline review comments that the head commit of a PR cannot have
// answered yet: placed after the last push, in a thread that is not resolved.
//
// A query of its own, for the open PRs that were found. The lookup by branch name
// in pr-readiness.ts asks for up to 10 PRs per branch; review threads in there would
// multiply its rate-limit cost, every two minutes.

import type { PrNewComments } from '../plugins/types';
import { githubRequest } from './github-api';

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
const BATCH_SIZE = 10;

const COMMENT_FIELDS = `
  author { login }
  commits(last: 1) { nodes { commit { committedDate checkSuites(first: 50) { nodes { createdAt } } } } }
  reviewThreads(last: 50) {
    nodes { isResolved comments(last: 10) { nodes { author { login } createdAt url replyTo { id } } } }
  }
`;

export interface RawPrComments {
  author: { login: string } | null;
  commits: { nodes: Array<{ commit: { committedDate: string | null; checkSuites: { nodes: Array<{ createdAt: string }> } | null } }> };
  reviewThreads: {
    nodes: Array<{
      isResolved: boolean;
      comments: { nodes: Array<{ author: { login: string } | null; createdAt: string; url: string; replyTo: { id: string } | null }> };
    }>;
  };
}

/**
 * When the head commit was pushed. GitHub does not tell, but it creates the check
 * suites right after a push; the commit itself can be hours older.
 */
function pushedAt(pr: RawPrComments): number | null {
  const commit = pr.commits.nodes[0]?.commit;
  const suites = (commit?.checkSuites?.nodes ?? []).map((s) => Date.parse(s.createdAt)).filter(Number.isFinite);
  if (suites.length > 0) return Math.min(...suites);
  const committed = Date.parse(commit?.committedDate ?? '');
  return Number.isFinite(committed) ? committed : null;
}

/** The new comments, or null when there are none. */
export function findNewComments(pr: RawPrComments): PrNewComments | null {
  const since = pushedAt(pr);
  if (since === null) return null;
  const found = pr.reviewThreads.nodes
    .filter((thread) => !thread.isResolved)
    .flatMap((thread) => thread.comments.nodes)
    // An answer from the PR's author, or from the agent working as them, asks for nothing.
    .filter((c) => Date.parse(c.createdAt) > since && !(c.replyTo && c.author?.login === pr.author?.login))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (found.length === 0) return null;
  return { count: found.length, authors: [...new Set(found.map((c) => c.author?.login ?? 'ghost'))], url: found[0].url };
}

/**
 * New comments per PR node id; a PR without any is left out. Throws when GitHub
 * refuses the request; a PR that this token cannot read is skipped.
 */
export async function fetchNewComments(accessToken: string, prIds: string[]): Promise<Map<string, PrNewComments>> {
  const results = new Map<string, PrNewComments>();
  const ids = [...new Set(prIds)];
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const batch = ids.slice(start, start + BATCH_SIZE);
    const query = `query(${batch.map((_, i) => `$id${i}: ID!`).join(', ')}) {
${batch.map((_, i) => `q${i}: node(id: $id${i}) { ... on PullRequest { ${COMMENT_FIELDS} } }`).join('\n')}
}`;
    const response = await githubRequest(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: Object.fromEntries(batch.map((id, i) => [`id${i}`, id])) }),
    }, { purpose: 'active-sessions:pr-comments' });
    if (!response.ok) throw new Error(`GitHub GraphQL API error ${response.status}`);
    const { data } = (await response.json()) as { data?: Record<string, RawPrComments | null> | null };
    if (!data) throw new Error('GitHub GraphQL API returned no data');
    batch.forEach((id, i) => {
      const pr = data[`q${i}`];
      const comments = pr?.reviewThreads ? findNewComments(pr) : null;
      if (comments) results.set(id, comments);
    });
  }
  return results;
}
