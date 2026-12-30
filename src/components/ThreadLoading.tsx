export function ThreadPlaceholder() {
  return <div className="messages thread-loading" aria-busy="true">
    <span className="sr-only">正在加载对话…</span>
    <div className="message" aria-hidden="true"><span className="avatar" /><div><span /></div></div>
    <div className="message" aria-hidden="true"><span className="avatar" /><div><span /><span /><span /></div></div>
  </div>;
}

// Keep the same layout while checking authentication, without rendering private data.
export default function ThreadLoading() {
  return <div className="workspace-shell">
    <aside className="side-rail" aria-hidden="true">
      <div className="brand"><span className="brand-mark">AI Workspace</span></div>
    </aside>
    <main className="main-panel">
      <header className="topbar"><div><p className="eyebrow">你的 AI 工作台</p><h1>对话中</h1></div></header>
      <section className="conversation" aria-live="polite"><ThreadPlaceholder /></section>
      <div className="composer-wrap"><div className="composer composer-loading" /></div>
    </main>
  </div>;
}
