export type RunnerSection = '/runner-home' | '/runner-history';
export type HistoryMode = 'push' | 'replace';

export function threadFromUrl() {
  const url = new URL(window.location.href);
  const match = /^\/thread\/([^/]+)\/?$/.exec(url.pathname);
  if (match) {
    try { return decodeURIComponent(match[1]); } catch { return null; }
  }
  return url.searchParams.get('threadId') || null;
}

export function updateThreadUrl(id: string | null, mode: HistoryMode) {
  const url = new URL(window.location.href);
  if (runnerSection()) url.hash = '';
  url.pathname = id ? `/thread/${encodeURIComponent(id)}` : '/';
  if (url.searchParams.has('threadId')) url.searchParams.delete('threadId');
  if (url.href === window.location.href) return;
  if (mode === 'push') window.history.pushState(null, '', url);
  else window.history.replaceState(window.history.state, '', url);
}

export function runnerSection(): RunnerSection | null {
  const { pathname, hash } = window.location;
  if (hash === '#runner-home') return '/runner-home';
  if (hash === '#runner-history') return '/runner-history';
  return pathname === '/runner-history' || pathname === '/runner-home' ? pathname : null;
}

export function updateRunnerUrl(section: RunnerSection, mode: HistoryMode) {
  const url = new URL(window.location.href);
  url.pathname = section;
  url.hash = '';
  url.searchParams.delete('threadId');
  if (url.href === window.location.href) return;
  if (mode === 'push') window.history.pushState(null, '', url);
  else window.history.replaceState(window.history.state, '', url);
}

// Keep selections tab- and account-local. Never store prompts or chat content.
export function workspaceSelection(userId: string | undefined, kind: 'thread' | 'task') {
  const key = `workspace:${kind}:${userId}`;
  return {
    read() {
      try { return userId ? sessionStorage.getItem(key) : null; } catch { return null; }
    },
    save(id: string) {
      if (!userId) return;
      try { sessionStorage.setItem(key, id); } catch { /* storage unavailable */ }
    },
  };
}
