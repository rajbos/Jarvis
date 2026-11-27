// ── Chat IPC handlers ─────────────────────────────────────────────────────────
import { BrowserWindow } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import {
  streamChat,
  chatWithTools,
  checkOllama,
  embedTexts,
  pickEmbedModel,
  ToolsNotSupportedError,
  type ChatMessage,
  type OllamaTool,
  type OllamaToolCall,
} from '../../services/ollama';
import { getConfigValue, getDatabasePath } from '../../storage/database';
import { buildSystemContext, searchReposForChat, searchSecretsForChat, searchOneNoteForChat, searchProjectBudgetForChat, searchFilesForChat, semanticSearchFilesForChat } from './db-helpers';
import { getIndexDbPath, openIndexDatabase } from '../../services/local-file-index';
import { safeHandle } from '../ipc-utils';
import { loadChatHistory, saveChatHistory, clearChatHistory } from './history';
import { readRecentLogLines } from '../../services/logger';

const activeChatAborts = new Map<number, AbortController>();

// ── Chat tools ────────────────────────────────────────────────────────────────

const CHAT_TOOLS: OllamaTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_secrets',
      description:
        'Search for GitHub Actions secret names across the user\'s personal repositories. ' +
        'Use this when the user asks about secrets, tokens, PATs, credentials, or any named ' +
        'secret stored as a GitHub Actions secret. Supports partial matching on the secret name.',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Partial or full secret name to search for (e.g. "PAT", "TOKEN", "AWS").',
          },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_repos',
      description:
        'Search the locally indexed GitHub repositories by name, org, description, or language. ' +
        'Use this whenever the user asks about specific repos or you need more detail than the ' +
        'system context snapshot provides. Supports fuzzy matching: the query is split into words ' +
        'and every word must appear somewhere in the repo record (in any order).',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'One or more search terms (space-separated). All terms must match.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_onenote',
      description:
        'Search the locally cached OneNote pages for content matching a query. ' +
        'Use this when the user asks about project-specific topics, meeting notes, decisions, ' +
        'requirements, or any information that may be documented in OneNote sections linked to a group. ' +
        'Supports partial matching: all words in the query must appear in the page title or content. ' +
        'Optionally filter results to a specific group by name.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'One or more search terms (space-separated). All terms must match somewhere in the page.',
          },
          group: {
            type: 'string',
            description: 'Optional group name to restrict the search (partial match). Omit to search all groups.',
          },
          since: {
            type: 'string',
            description: 'Optional ISO date string (YYYY-MM-DD). When provided, only pages last modified on or after this date are returned. Use this to answer questions like "notes from this week" by computing the date from today.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_project_budget',
      description:
        'Search for projects linked to a customer group and retrieve budget/actuals metadata. ' +
        'Use this when the user asks about project budgets, costs, actuals, spending, financial status, ' +
        'or project economics for a specific customer. Returns linked project names, paths, and notes. ' +
        'Actual detailed budget/actuals numbers are in the project management system (Rudder, Jira, finance tools).',
      parameters: {
        type: 'object',
        properties: {
          group_name: {
            type: 'string',
            description: 'The customer group name (e.g., "Acme Corp", "Northwind", "Globex"). Will perform a partial match.',
          },
        },
        required: ['group_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description:
        'Search over file paths and file contents of the local git clones Jarvis has indexed. ' +
        'Use this when the user asks where a script, config or document lives, or which file does or ' +
        'mentions something (e.g. "where is the script that does X"). With mode "text" (default) all ' +
        'words must match (prefix matching). With mode "semantic" the query is matched by meaning via ' +
        'local embeddings — better for "where is the code that handles X" questions; when no embedding ' +
        'model is available it falls back to full-text automatically. Returns absolute paths with a snippet.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'One or more search terms, or a natural-language "where is …" question.',
          },
          mode: {
            type: 'string',
            description: '"text" (default, full-text) or "semantic" (embedding-based, falls back to full-text when Ollama has no embedding model).',
          },
          repoPath: {
            type: 'string',
            description: 'Optional absolute local path of one repo to restrict the search to.',
          },
          kind: {
            type: 'string',
            description: 'Optional file kind filter: script, doc, config, source or other.',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of files to return. Defaults to 10, at most 20.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_app_log',
      description:
        'Read the most recent lines of the Jarvis application log. Use this when the user asks why ' +
        'something in Jarvis failed (update checks, sync, sign-in, background tasks) or wants to know ' +
        'what Jarvis has been doing. Optionally filter to lines containing a tag such as "[Updates]".',
      parameters: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            description: 'Optional case-sensitive substring; only lines containing it are returned (e.g. "[Updates]", "ERROR").',
          },
          lines: {
            type: 'number',
            description: 'How many lines to return, newest last. Defaults to 40, at most 200.',
          },
        },
        required: [],
      },
    },
  },
];

const APP_LOG_DEFAULT_LINES = 40;
const APP_LOG_MAX_LINES = 200;

export function readAppLogForChat(filter?: string, lines?: number): string {
  const count = Math.min(APP_LOG_MAX_LINES, Math.max(1, Math.floor(lines ?? APP_LOG_DEFAULT_LINES)));
  const result = readRecentLogLines(count, filter || undefined);
  if (result.length === 0) {
    return filter ? `No log lines containing "${filter}" were found.` : 'The application log is empty or file logging is off.';
  }
  return result.join('\n');
}

/** Open the file index read-only-in-spirit (never saved), search, and close it again. */
export async function searchFilesFromIndex(
  query: string,
  repoPath?: string,
  kind?: string,
  limit?: number,
  mode?: 'text' | 'semantic',
): Promise<string> {
  const dbPath = getDatabasePath();
  if (!dbPath) return searchFilesForChat(null, query);
  const idx = await openIndexDatabase(getIndexDbPath(dbPath));
  try {
    if (mode === 'semantic') {
      // Semantic path: embed the query with the local Ollama model; when no
      // embedding model is available semanticSearchLocalFiles falls back to FTS.
      let model: string | null = null;
      let embed: ((texts: string[]) => Promise<number[][]>) | undefined;
      try {
        model = pickEmbedModel(await checkOllama());
        if (model) embed = (texts: string[]) => embedTexts(model!, texts);
      } catch {
        // Ollama down — the fallback inside semanticSearchLocalFiles handles it.
      }
      return await semanticSearchFilesForChat(idx, query, { embed, model, repoPath, limit });
    }
    return searchFilesForChat(idx, query, { repoPath, kind, limit });
  } finally {
    idx.close();
  }
}

async function dispatchToolCall(db: SqlJsDatabase, call: OllamaToolCall): Promise<string> {
  if (call.function.name === 'search_files') {
    const args = call.function.arguments;
    const limit = Number(args['limit']);
    try {
      return await searchFilesFromIndex(
        String(args['query'] ?? ''),
        args['repoPath'] != null ? String(args['repoPath']) : undefined,
        args['kind'] != null ? String(args['kind']) : undefined,
        Number.isFinite(limit) ? limit : undefined,
        args['mode'] === 'semantic' ? 'semantic' : undefined,
      );
    } catch (err) {
      return `File search failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  if (call.function.name === 'search_repos') {
    const query = String(call.function.arguments['query'] ?? '');
    return searchReposForChat(db, query);
  }
  if (call.function.name === 'search_secrets') {
    const pattern = String(call.function.arguments['pattern'] ?? '');
    return searchSecretsForChat(db, pattern);
  }
  if (call.function.name === 'search_onenote') {
    const query = String(call.function.arguments['query'] ?? '');
    const group = call.function.arguments['group'] != null ? String(call.function.arguments['group']) : undefined;
    const since = call.function.arguments['since'] != null ? String(call.function.arguments['since']) : undefined;
    return searchOneNoteForChat(db, query, group, since);
  }
  if (call.function.name === 'search_project_budget') {
    const groupName = String(call.function.arguments['group_name'] ?? '');
    return searchProjectBudgetForChat(db, groupName);
  }
  if (call.function.name === 'read_app_log') {
    const filter = call.function.arguments['filter'] != null ? String(call.function.arguments['filter']) : undefined;
    const lines = Number(call.function.arguments['lines']);
    return readAppLogForChat(filter, Number.isFinite(lines) ? lines : undefined);
  }
  return `Unknown tool: ${call.function.name}`;
}

// ── Handler registration ──────────────────────────────────────────────────────

export function registerHandlers(db: SqlJsDatabase, _getWindow: () => BrowserWindow | null): void {
  safeHandle('chat:send', (event, userMessages: Array<{ role: string; content: string }>) => {
    if (!Array.isArray(userMessages) || userMessages.length === 0) return { ok: false, error: 'Invalid messages' };
    for (const msg of userMessages) {
      if (typeof msg !== 'object' || msg === null) return { ok: false, error: 'Invalid message entry' };
      if (typeof msg.role !== 'string' || typeof msg.content !== 'string') return { ok: false, error: 'Invalid message fields' };
    }

    const model = getConfigValue(db, 'selected_ollama_model');
    if (!model) {
      event.sender.send('chat:error', 'No Ollama model selected. Please select a model in the main window.');
      return { ok: false };
    }

    const existing = activeChatAborts.get(event.sender.id);
    if (existing) {
      existing.abort();
      activeChatAborts.delete(event.sender.id);
    }

    const controller = new AbortController();
    activeChatAborts.set(event.sender.id, controller);

    const systemContext = buildSystemContext(db);
    const messages: ChatMessage[] = [
      { role: 'system', content: systemContext },
      ...userMessages.map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    ];

    void (async () => {
      try {
        const MAX_TOOL_ROUNDS = 5;
        let round = 0;
        let toolsSupported = true;
        while (round < MAX_TOOL_ROUNDS) {
          round++;
          let content: string;
          let tool_calls: OllamaToolCall[];
          try {
            ({ content, tool_calls } = await chatWithTools(model, messages, CHAT_TOOLS, controller.signal));
          } catch (err) {
            if (err instanceof ToolsNotSupportedError) {
              toolsSupported = false;
              break;
            }
            throw err;
          }

          if (tool_calls.length === 0) {
            const words = content.split(/(\s+)/);
            for (const chunk of words) {
              if (controller.signal.aborted) return;
              if (!event.sender.isDestroyed()) event.sender.send('chat:token', chunk);
            }
            break;
          }

          (messages as Array<ChatMessage & { tool_calls?: OllamaToolCall[] }>).push({
            role: 'assistant',
            content,
            tool_calls,
          });

          for (const call of tool_calls) {
            const result = await dispatchToolCall(db, call);
            (messages as Array<ChatMessage & { name?: string }>).push({
              role: 'tool' as ChatMessage['role'],
              content: result,
              name: call.function.name,
            });
          }
        }

        if (!toolsSupported) {
          await streamChat(model, messages, (token) => {
            if (!event.sender.isDestroyed()) event.sender.send('chat:token', token);
          }, controller.signal);
        }

        if (!event.sender.isDestroyed()) event.sender.send('chat:done');
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        activeChatAborts.delete(event.sender.id);
      }
    })();

    return { ok: true };
  });

  safeHandle('chat:abort', (event) => {
    const ctrl = activeChatAborts.get(event.sender.id);
    if (ctrl) {
      ctrl.abort();
      activeChatAborts.delete(event.sender.id);
    }
    return { ok: true };
  });

  safeHandle('chat:load-history', () => loadChatHistory(db));
  safeHandle('chat:save-history', (_event, messages: unknown) => {
    saveChatHistory(db, messages);
    return { ok: true };
  });
  safeHandle('chat:clear-history', () => {
    clearChatHistory(db);
    return { ok: true };
  });
}
