import { useEffect, useRef, useState } from 'react';
import { Check, FileText, Sparkles } from 'lucide-react';
import {
  createRunnerHandoff,
  previewRunnerHandoff,
  searchHandoffUsers,
  summarizeRunnerHandoff,
  type Handoff,
  type HandoffKind,
  type HandoffPreview,
  type HandoffUser,
  type RunnerTask,
} from '../services/runnerService';

const kinds: Array<{ value: HandoffKind; label: string; hint: string }> = [
  { value: 'self', label: '换设备续做', hint: '仅交给自己的另一台 Runner。' },
  { value: 'development', label: '交给开发', hint: '共享已确认摘要和固定 Git 版本。' },
  { value: 'testing', label: '交给测试', hint: '共享已确认摘要和固定 Git 版本。' },
];

function RecipientProfile({ user }: { user: HandoffUser }) {
  const [failedAvatar, setFailedAvatar] = useState('');
  return <span className="runner-handoff-profile">
    <span className="runner-handoff-avatar" aria-hidden="true">
      {user.avatar && user.avatar !== failedAvatar
        ? <img src={user.avatar} alt="" referrerPolicy="no-referrer" onError={event => setFailedAvatar(event.currentTarget.getAttribute('src') ?? '')} />
        : Array.from(user.name)[0]}
    </span>
    <span>{user.name}{user.email && <small>{user.email}</small>}</span>
  </span>;
}

export default function RunnerHandoffDialog({ task, onDone, onError }: {
  task: RunnerTask;
  onDone: (handoff: Handoff) => void;
  onError: (error: unknown) => void;
}) {
  const [kind, setKind] = useState<HandoffKind>('self');
  const [users, setUsers] = useState<HandoffUser[]>([]);
  const [recipient, setRecipient] = useState<HandoffUser | null>(null);
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState<'preview' | 'summary' | 'submit' | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [summaryError, setSummaryError] = useState('');
  const [error, setError] = useState('');
  const searchRequest = useRef<AbortController | null>(null);
  const summaryRequest = useRef<AbortController | null>(null);
  const kindRef = useRef(kind);
  kindRef.current = kind;

  useEffect(() => () => {
    searchRequest.current?.abort();
    summaryRequest.current?.abort();
  }, []);

  useEffect(() => {
    searchRequest.current?.abort();
    setUsers([]);
    if (kind === 'self' || !query.trim()) return;
    const controller = new AbortController();
    searchRequest.current = controller;
    const timer = window.setTimeout(() => {
      void searchHandoffUsers(query.trim(), controller.signal).then(({ users: found }) => {
        if (!controller.signal.aborted) setUsers(found);
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '搜索接收人失败，请重试。');
      });
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [kind, query]);

  function changeKind(next: HandoffKind) {
    if (next === kind) return;
    summaryRequest.current?.abort();
    setKind(next);
    setRecipient(null);
    setQuery('');
    setError('');
    setSummaryError('');
    if (busy === 'summary') setBusy(null);
  }

  async function previewChanges() {
    setPreview(null);
    setBusy('preview');
    setPreviewError('');
    setError('');
    try {
      setPreview(await previewRunnerHandoff(task.id));
    } catch (reason) {
      setPreviewError(reason instanceof Error ? reason.message : '无法预览交接内容，请重试。');
      onError(reason);
    } finally {
      setBusy(null);
    }
  }

  async function generateSummary() {
    summaryRequest.current?.abort();
    const controller = new AbortController();
    summaryRequest.current = controller;
    const requestedKind = kind;
    setBusy('summary');
    setSummaryError('');
    setError('');
    try {
      const result = await summarizeRunnerHandoff(task.id, requestedKind, controller.signal);
      if (!controller.signal.aborted && requestedKind === kindRef.current) setSummary(result.summary);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setSummaryError(reason instanceof Error ? reason.message : 'AI 摘要生成失败，请手动填写后提交。');
        onError(reason);
      }
    } finally {
      if (summaryRequest.current === controller) {
        summaryRequest.current = null;
        setBusy(current => current === 'summary' ? null : current);
      }
    }
  }

  async function submit() {
    if (!preview || !summary.trim() || (kind !== 'self' && !recipient)) return;
    setBusy('submit');
    setError('');
    try {
      const { handoff } = await createRunnerHandoff(task.id, {
        id: preview.id,
        kind,
        ...(kind === 'self' ? {} : { recipientId: recipient!.id }),
        summary: summary.trim(),
      });
      onDone(handoff);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '提交交接失败，请重试。';
      setError(message);
      onError(reason);
    } finally {
      setBusy(null);
    }
  }

  return <div className="runner-handoff-dialog-content">
    <h2>交接任务</h2>
    <p className="runner-handoff-intro">交接会创建并推送专用分支，接收方只会获得下方确认的摘要和固定版本，不会获得原任务记录、工具授权或本机会话。</p>
    <fieldset className="runner-modes runner-handoff-kinds" disabled={busy === 'submit'}>
      <legend>交接场景</legend>
      {kinds.map(item => <label key={item.value}>
        <input type="radio" name="handoff-kind" checked={kind === item.value} onChange={() => changeKind(item.value)} />
        {item.label}<small>{item.hint}</small>
      </label>)}
    </fieldset>
    {kind !== 'self' && <div className="runner-prompt">接收人
      {recipient ? <div className="runner-handoff-recipient">
        <RecipientProfile user={recipient} />
        <button type="button" disabled={busy === 'submit'} onClick={() => setRecipient(null)}>重新选择</button>
      </div> : <>
        <input aria-label="搜索接收人" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索姓名、账号或邮箱" />
        {query.trim() && <ul className="runner-handoff-users">{users.length ? users.map(user => <li key={user.id}>
          <button type="button" onClick={() => { setRecipient(user); setQuery(''); }}><RecipientProfile user={user} /></button>
        </li>) : <li className="runner-handoff-empty">未找到匹配的接收人。</li>}</ul>}
      </>}
    </div>}
    <section className="runner-handoff-step">
      <div><strong>1. 预览交接内容</strong><p>预览不会提交或推送。确认后将按任务工作区当前内容提交，分支对有仓库权限的成员可见。</p></div>
      <button type="button" className="runner-secondary" disabled={!!busy} onClick={() => void previewChanges()}>
        <FileText size={15} /> {busy === 'preview' ? '正在预览…' : preview ? '重新预览' : '预览改动'}
      </button>
      {previewError && <p className="runner-handoff-error" role="alert">{previewError}</p>}
      {preview && <div className="runner-handoff-preview">
        <p><b>{preview.repository}</b> · {preview.branch}</p>
        <p>当前版本：<code>{preview.head}</code></p>
        {preview.commits.length > 0 && <p>待推送提交：{preview.commits.join('、')}</p>}
        <details><summary>改动文件（{preview.files.length}）</summary><ul>{preview.files.map(file => <li key={file}><code>{file}</code></li>)}</ul></details>
      </div>}
    </section>
    <label className="runner-prompt">
      <span>交接摘要（必填，最多 6000 字）</span>
      <textarea aria-label="交接摘要" value={summary} maxLength={6000} rows={7} disabled={busy === 'summary' || busy === 'submit'} onChange={event => { setSummary(event.target.value); setSummaryError(''); }} placeholder="说明需求、已完成内容、待办和验收项…" />
    </label>
    <button type="button" className="runner-plain runner-handoff-generate" disabled={!!busy} onClick={() => void generateSummary()}>
      <Sparkles size={15} /> {busy === 'summary' ? 'AI 正在生成…' : 'AI 生成摘要'}
    </button>
    {summaryError && <p className="runner-handoff-error" role="alert">{summaryError}</p>}
    {error && <p className="runner-handoff-error" role="alert">{error}</p>}
    <footer><button type="button" className="runner-primary" disabled={!preview || !summary.trim() || summary.length > 6000 || (kind !== 'self' && !recipient) || !!busy} onClick={() => void submit()}>
      <Check size={16} /> {busy === 'submit' ? '正在提交并交接…' : '确认提交并交接'}
    </button></footer>
  </div>;
}
