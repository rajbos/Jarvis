import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import type { Repo, SemanticHit } from '../types';
import { isIpcError } from '../types';
import { repoWebUrl } from '../shared/github-urls';
import { useTimeouts } from '../shared/timeouts';

type SearchMode = 'repos' | 'files';

interface FileSearchResult {
  ok: true;
  mode: 'semantic' | 'full-text';
  model: string | null;
  embeddingsAvailable: boolean;
  hits: SemanticHit[];
}

/** Folder part of an absolute path, without Node's path module. */
function dirName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : p;
}

export function SearchBar() {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('repos');
  const [results, setResults] = useState<Repo[] | null>(null);
  const [fileResults, setFileResults] = useState<FileSearchResult | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [showResults, setShowResults] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const timeouts = useTimeouts();

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setShowResults(false);
      }
    };
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, []);

  const onInput = useCallback((e: Event) => {
    const q = (e.target as HTMLInputElement).value;
    setQuery(q);
    timeouts.clear('search');
    if (q.trim().length < 2) {
      setShowResults(false);
      setResults(null);
      setFileResults(null);
      setSearchError(null);
      return;
    }
    timeouts.set('search', async () => {
      try {
        if (mode === 'files') {
          // Semantic search over the local file index; the main process falls
          // back to full-text when no Ollama embedding model is available.
          const r = await window.jarvis.localSemanticSearch(q.trim());
          if (isIpcError(r)) {
            console.error('[Search]', r.error);
            setSearchError(r.error);
            setFileResults(null);
            setShowResults(true);
            return;
          }
          setSearchError(null);
          setFileResults(r);
          setResults(null);
          setShowResults(true);
          return;
        }
        const r = await window.jarvis.searchRepos(q.trim());
        if (isIpcError(r)) {
          console.error('[Search]', r.error);
          setSearchError(r.error);
          setResults(null);
          setShowResults(true);
          return;
        }
        setSearchError(null);
        setResults(r);
        setFileResults(null);
        setShowResults(true);
      } catch (err) {
        console.error('[Search]', err);
      }
    }, 200);
  }, [timeouts, mode]);

  const onKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      setShowResults(false);
      (e.target as HTMLInputElement).blur();
    }
  }, []);

  const switchMode = useCallback((m: SearchMode) => {
    setMode(m);
    setResults(null);
    setFileResults(null);
    setSearchError(null);
    if (query.trim().length >= 2) {
      // Re-run the current query in the new mode.
      timeouts.clear('search');
      timeouts.set('search', async () => {
        try {
          if (m === 'files') {
            const r = await window.jarvis.localSemanticSearch(query.trim());
            if (!isIpcError(r)) {
              setSearchError(null);
              setFileResults(r);
              setResults(null);
              setShowResults(true);
            }
          } else {
            const r = await window.jarvis.searchRepos(query.trim());
            if (!isIpcError(r)) {
              setSearchError(null);
              setResults(r);
              setFileResults(null);
              setShowResults(true);
            }
          }
        } catch (err) {
          console.error('[Search]', err);
        }
      }, 200);
    } else {
      setShowResults(false);
    }
  }, [timeouts, query]);

  return (
    <div class="search-wrap" ref={wrapRef}>
      <span class="search-icon">{'\uD83D\uDD0D'}</span>
      <input
        type="text"
        placeholder={mode === 'repos' ? 'Search repositories\u2026' : 'Search local files by meaning\u2026'}
        autocomplete="off"
        spellcheck={false}
        value={query}
        onInput={onInput}
        onKeyDown={onKeyDown}
      />
      <div class="search-mode-toggle" role="group" aria-label="Search scope">
        <button
          class={`search-mode-btn${mode === 'repos' ? ' search-mode-btn--active' : ''}`}
          onClick={() => switchMode('repos')}
        >Repos</button>
        <button
          class={`search-mode-btn${mode === 'files' ? ' search-mode-btn--active' : ''}`}
          title="Semantic search inside indexed local files (falls back to full-text when no embedding model is available)"
          onClick={() => switchMode('files')}
        >Files</button>
      </div>
      {showResults && (
        <div class="search-results">
          {searchError && (
            <div class="search-empty">{'Search failed: ' + searchError}</div>
          )}
          {!searchError && mode === 'repos' && results && results.length === 0 && (
            <div class="search-empty">No repositories found</div>
          )}
          {!searchError && mode === 'files' && fileResults && fileResults.hits.length === 0 && (
            <div class="search-empty">
              {fileResults.mode === 'semantic' ? 'No similar files found' : 'No files match (full-text)'}
            </div>
          )}
          {!searchError && mode === 'repos' && results &&
            results.map((repo) => {
              const slash = repo.full_name.indexOf('/');
              const orgPart = slash !== -1 ? repo.full_name.slice(0, slash) : '';
              return (
                <div
                  key={repo.full_name}
                  class="search-result-item"
                  onClick={() => {
                    window.jarvis.openUrl(repoWebUrl(repo.full_name, repo.host));
                    setShowResults(false);
                  }}
                >
                  <div class="sri-main">
                    <button type="button" class="sri-name card-title-btn">{repo.name}</button>
                    <div class="sri-org">{orgPart || 'personal'}</div>
                  </div>
                  <div class="sri-side">
                    {repo.language && <span class="sri-lang">{repo.language}</span>}
                    {!!repo.fork && <span class="sri-badge">fork</span>}
                    {!!repo.archived && <span class="sri-badge">archived</span>}
                    {!!repo.private && <span class="sri-badge">private</span>}
                  </div>
                </div>
              );
            })}
          {!searchError && mode === 'files' && fileResults &&
            fileResults.hits.map((hit) => (
              <div
                key={hit.absolutePath + ':' + (hit.score ?? 0).toFixed(4)}
                class="search-result-item search-result-file"
                title={hit.absolutePath}
                onClick={() => {
                  void window.jarvis.localOpenFolder(dirName(hit.absolutePath));
                  setShowResults(false);
                }}
              >
                <div class="sri-main">
                  <button type="button" class="sri-name card-title-btn">{hit.relativePath}</button>
                  <div class="sri-org">
                    {hit.repoName ?? hit.repoPath}
                    {hit.snippet ? ` \u2014 ${hit.snippet.slice(0, 80)}` : ''}
                  </div>
                </div>
                <div class="sri-side">
                  {hit.score != null && (
                    <span class="sri-badge" title={`cosine similarity (${fileResults.mode}, model ${fileResults.model ?? '?'})`}>
                      {(hit.score * 100).toFixed(0)}%
                    </span>
                  )}
                  <span class="sri-badge">{hit.kind}</span>
                </div>
              </div>
            ))}
          {!searchError && mode === 'files' && fileResults && fileResults.hits.length > 0 && (
            <div class="search-empty search-mode-note">
              {fileResults.mode === 'semantic'
                ? `semantic \u00B7 ${fileResults.model ?? 'unknown model'}`
                : 'full-text fallback \u00B7 no embedding model available'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
