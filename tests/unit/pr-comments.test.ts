import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchNewComments, findNewComments, type RawPrComments } from '../../src/services/pr-comments';

const at = (minute: number) => `2030-01-16T12:${String(minute).padStart(2, '0')}:00Z`;
type Comment = [login: string | null, minute: number, reply?: boolean];

/** Committed at 12:00, pushed at 12:10. */
function rawPr(threads: Array<{ resolved?: boolean; comments: Comment[] }>, suites: number[] = [11, 10]): RawPrComments {
  return {
    author: { login: 'me' },
    commits: { nodes: [{ commit: { committedDate: at(0), checkSuites: { nodes: suites.map((m) => ({ createdAt: at(m) })) } } }] },
    reviewThreads: {
      nodes: threads.map(({ resolved = false, comments }) => ({
        isResolved: resolved,
        comments: { nodes: comments.map(([login, minute, reply]) => ({ author: login ? { login } : null, createdAt: at(minute), url: `https://github.com/o/r/pull/1#${minute}`, replyTo: reply ? { id: 'x' } : null })) },
      })),
    },
  };
}

describe('findNewComments', () => {
  it('counts the comments after the push, and links to the oldest', () => {
    const pr = rawPr([{ comments: [['reviewer', 30]] }, { comments: [['bot', 5], ['reviewer', 20, true]] }]);
    expect(findNewComments(pr)).toEqual({ count: 2, authors: ['reviewer'], url: 'https://github.com/o/r/pull/1#20' });
  });

  it('leaves out what was there before the push, also when the commit is older than the comment', () => {
    expect(findNewComments(rawPr([{ comments: [['reviewer', 5]] }]))).toBeNull();
  });

  it('uses the commit date when there are no check suites', () => {
    expect(findNewComments(rawPr([{ comments: [['reviewer', 5]] }], []))?.count).toBe(1);
  });

  it('leaves out resolved threads and the answers of the author', () => {
    expect(findNewComments(rawPr([
      { resolved: true, comments: [['reviewer', 20]] },
      { comments: [['reviewer', 5], ['me', 20, true]] },
    ]))).toBeNull();
  });

  it('counts a thread the author opened: a note to the agent on your own PR', () => {
    expect(findNewComments(rawPr([{ comments: [['me', 20]] }, { comments: [[null, 21]] }]))).toMatchObject({ count: 2, authors: ['me', 'ghost'] });
  });
});

describe('fetchNewComments', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stub = (answer: (variables: Record<string, string>) => unknown, status = 200) => {
    const mock = vi.fn(async (_url: string, init: { body: string }) =>
      new Response(JSON.stringify(answer((JSON.parse(init.body) as { variables: Record<string, string> }).variables)), { status }));
    vi.stubGlobal('fetch', mock);
    return mock;
  };

  it('asks for 10 PRs at a time, each once, and skips those it may not read', async () => {
    const fetchMock = stub((variables) => ({
      data: Object.fromEntries(Object.entries(variables).map(([key, id]) => [key.replace('id', 'q'), id === 'pr3' ? null : rawPr([{ comments: [['reviewer', 20]] }])])),
      errors: [{ message: 'no access' }],
    }));
    const ids = Array.from({ length: 12 }, (_, i) => `pr${i}`);
    const found = await fetchNewComments('tok', [...ids, 'pr0']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([...found.keys()]).toEqual(ids.filter((id) => id !== 'pr3'));
  });

  it('asks nothing without PRs, and throws when GitHub refuses', async () => {
    const fetchMock = stub(() => ({}), 500);
    expect((await fetchNewComments('tok', [])).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(fetchNewComments('tok', ['pr0'])).rejects.toThrow('500');
  });
});
