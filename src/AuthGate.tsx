import { useEffect, useState } from 'react';
import App from './App';
import ThreadLoading from './components/ThreadLoading';
import { getCurrentUser, logout, type AuthUser, UnauthorizedError } from './services/authService';
import { threadFromUrl, updateThreadUrl } from './services/workspaceNavigation';

// The login service redirects back to the root. Carry just the selected ID across that round trip.
const loginThreadKey = 'workspace:login-thread';

function rememberLoginThread() {
  const id = threadFromUrl();
  try {
    if (id) sessionStorage.setItem(loginThreadKey, id);
    else sessionStorage.removeItem(loginThreadKey);
  } catch { /* storage unavailable */ }
}

type AuthState =
  | { type: 'loading' }
  | { type: 'authenticated'; user: AuthUser }
  | { type: 'unauthenticated'; message?: string };

function getCallbackErrorMessage(): string | undefined {
  const authError = new URLSearchParams(window.location.search).get('authError');
  if (!authError) return undefined;

  const knownErrors: Record<string, string> = {
    cancelled: '登录已取消，请重新登录。',
    expired: '登录已过期，请重新登录。',
    failed: '登录未完成，请稍后重试。',
    state_invalid: '登录验证已失效，请重新登录。',
    login_unavailable: '登录服务暂时不可用，请稍后重试。',
    access_denied: '未能完成登录，请重新登录。',
  };
  return knownErrors[authError.toLowerCase()] ?? '登录未完成，请重新登录。';
}

function LoginScreen({ message }: { message?: string }) {
  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="login-title">

        <p className="eyebrow">你的 AI 工作台</p>
        <h1 id="login-title">欢迎回到 AI Workspace</h1>
        <p className="login-copy">登录后即可继续在你的专属工作台中思考、创作与协作。</p>
        {message && <p className="login-error" role="alert">{message}</p>}
        <a className="login-button" href="/api/auth/login" onClick={rememberLoginThread}>登录并继续 <span aria-hidden="true">→</span></a>
        <p className="login-note">我们会在安全登录完成后带你返回这里。</p>
      </section>
    </main>
  );
}

export default function AuthGate() {
  const [state, setState] = useState<AuthState>({ type: 'loading' });
  const [logoutError, setLogoutError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    getCurrentUser(controller.signal)
      .then((user) => {
        if (controller.signal.aborted) return;
        try {
          const linked = sessionStorage.getItem(loginThreadKey);
          sessionStorage.removeItem(loginThreadKey);
          if (linked && !threadFromUrl()) updateThreadUrl(linked, 'replace');
        } catch { /* storage unavailable */ }
        setState({ type: 'authenticated', user });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          type: 'unauthenticated',
          message: error instanceof UnauthorizedError ? getCallbackErrorMessage() : '暂时无法确认登录状态，请稍后重试。',
        });
      });
    return () => controller.abort();
  }, []);

  async function handleLogout() {
    try {
      await logout();
    } catch {
      setLogoutError('退出登录未成功，请检查网络后重试。');
      return;
    }
    setLogoutError('');
    updateThreadUrl(null, 'replace');
    setState({ type: 'unauthenticated', message: undefined });
  }

  function handleUnauthorized() {
    setState({ type: 'unauthenticated', message: '登录已过期，请重新登录。' });
  }

  if (state.type === 'loading') {
    if (threadFromUrl()) return <ThreadLoading />;
    return <main className="login-shell"><p className="auth-loading" role="status">正在确认登录状态…</p></main>;
  }

  if (state.type === 'unauthenticated') return <LoginScreen message={state.message} />;

  return <>
    {logoutError && <p role="alert" className="login-error">{logoutError}</p>}
    <App key={state.user.id} user={state.user} onLogout={handleLogout} onUnauthorized={handleUnauthorized} />
  </>;
}
