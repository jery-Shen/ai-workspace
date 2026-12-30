import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import ThreadMenu, { type ThreadMenuTarget } from '../components/ThreadMenu';
import { ArrowDown, BookOpen, Code2, Compass, Ellipsis, Laptop, Lightbulb, Plus, Settings2 } from 'lucide-react';
import ChatComposer from '../components/ChatComposer';
import ToolScenarioPicker from '../components/ToolScenarioPicker';
import ChatMessageItem from '../components/ChatMessageItem';
import { ThreadPlaceholder } from '../components/ThreadLoading';
import type { ChatDraft, ChatMessage, ChatStatus, CustomModel, ThreadSummary, ToolScenario } from '../types';
import { customModelId } from '../services/customModels';

interface HomeViewProps {
  drafts: Map<string, ChatDraft>;
  toolScenario: string;
  toolScenarios: ToolScenario[];
  toolsLoading: boolean;
  toolsError: string | null;
  missingToolScenario: boolean;
  onToolScenarioChange: (value: string) => void;
  messages: ChatMessage[];
  busy: boolean;
  status: ChatStatus | null;
  statusError: string | null;
  selectedModel: string | null;
  customModels: CustomModel[];
  customSelected: boolean;
  missingCustomSelection: boolean;
  onConfigureModels: () => void;
  modelSavePending: boolean;
  canSend: boolean;
  /** The selected conversation belongs to another channel (external channels): show it, but no composer. */
  readOnly: boolean;
  /** That channel is generating right now; messages refresh automatically. */
  remoteActive: boolean;
  onModelChange: (model: string) => void;
  onSend: (message: string, images?: File[]) => void;
  onStop: () => void;
  onNewConversation: () => void;
  threads: ThreadSummary[];
  runningIds: ReadonlySet<string>;
  activeThreadId: string | null;
  loadingThread: boolean;
  historyLoading: boolean;
  historyError: string | null;
  onThreadSelect: (id: string) => void;
  onThreadDelete: (id: string) => Promise<void>;
  onRunnerProposalAction: (id: string, action: 'confirm' | 'cancel') => Promise<void>;
  onOpenRunner: (taskId?: string) => void;
  user?: { name: string };
  onLogout?: () => void;
}

function threadTime(value: ThreadSummary['updatedAt']) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes}分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}小时前`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}天前`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

const suggestions = [
  { icon: Lightbulb, title: '梳理一个想法', text: '帮我把一个模糊的产品点子拆成可执行的计划' },
  { icon: Code2, title: '解决技术问题', text: '解释这段报错，并给我一个稳妥的修复方案' },
  { icon: Compass, title: '探索与研究', text: '为我对比三种方案，说明适用场景与取舍' },
  { icon: BookOpen, title: '写作与表达', text: '把这些要点整理成一封清晰、得体的邮件' },
];

export default function HomeView({ drafts, toolScenario, toolScenarios, toolsLoading, toolsError, missingToolScenario, onToolScenarioChange, messages, busy, status, statusError, selectedModel, customModels, customSelected, missingCustomSelection, onConfigureModels, modelSavePending, canSend, readOnly, remoteActive, onModelChange, onSend, onStop, onNewConversation, threads, runningIds, activeThreadId, loadingThread, historyLoading, historyError, onThreadSelect, onThreadDelete, onRunnerProposalAction, onOpenRunner, user, onLogout }: HomeViewProps) {
  const isEmpty = messages.length === 0;
  const showWelcome = isEmpty && !loadingThread && !historyLoading;
  const panel = useRef<HTMLElement>(null);
  const conversation = useRef<HTMLElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [showLatest, setShowLatest] = useState(false);

  function scrollToLatest() {
    following.current = true;
    setShowLatest(false);
    const el = panel.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  function handleScroll() {
    const el = panel.current!;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    setShowLatest(!following.current);
  }

  useLayoutEffect(() => {
    following.current = true;
    setShowLatest(false);
    if (isEmpty) panel.current!.scrollTop = 0;
  }, [activeThreadId, isEmpty]);

  // A new turn should bring its own message into view even when reading older replies.
  useLayoutEffect(() => {
    if (busy) scrollToLatest();
  }, [busy]);

  useLayoutEffect(() => {
    if (isEmpty) return;
    function followLatest() {
      if (following.current) scrollToLatest();
    }
    followLatest();
    if (typeof ResizeObserver === 'undefined') return;
    // Streaming text, loaded media and a growing draft can all move the bottom.
    const observer = new ResizeObserver(followLatest);
    observer.observe(panel.current!);
    observer.observe(conversation.current!);
    observer.observe(composer.current!);
    return () => observer.disconnect();
  }, [activeThreadId, isEmpty]);
  const missingGatewayModel = status?.available && selectedModel && !customSelected && !missingCustomSelection && !status.models?.some((item) => item.id === selectedModel);
  const unavailableMessage = readOnly || customSelected ? null
    : missingCustomSelection ? '此历史会话使用的自定义模型已不可用，请配置或切换模型继续对话。'
    : !status ? statusError
    : status.refreshing && !status.models?.length ? null
    : !status.available ? status.message || (customModels.length ? '服务端模型暂不可用；如需使用自定义模型，请手动选择后再发送。' : 'AI 服务暂不可用。')
    : missingGatewayModel ? '当前模型已不可用，请切换模型继续对话。'
    : !selectedModel ? '当前没有可用模型。' : null;
  const badgeText = readOnly ? remoteActive ? '对方正在回答' : '外部会话 · 只读'
    : customSelected ? '自定义模型已就绪'
    : unavailableMessage ? 'AI 服务未就绪'
    : !status ? '正在连接…'
    : status.refreshing ? status.cached ? '使用缓存 · 更新中' : '正在更新模型列表…'
    : status.cached ? '模型列表更新失败 · 使用缓存'
    : status.authentication === 'gateway' ? 'AI 网关已就绪' : 'AI 配置待验证';
  const selectedScenario = toolScenarios.find((scenario) => scenario.id === toolScenario);
  const missingCapabilities = selectedScenario?.missingCapabilities ?? [];
  const toolsWarning = missingToolScenario || toolsError || missingCapabilities.length > 0;
  const modelHint = isEmpty ? '回答可能不准确，请在重要决策前核对信息。' : '切换模型后继续提问，新模型会收到对话上下文，可能包括图片、工具调用和结果。';
  const toolsHint = missingToolScenario ? '此会话的工具场景已不可用，请切换场景开启新对话。' : toolScenario === 'none' ? '纯聊天，不挂载业务工具。' : toolScenario === 'auto' ? '工具较少时直接加载，较多时按需发现。' : selectedScenario?.description || '仅使用所选业务场景的授权工具。';
  const toolPicker = <ToolScenarioPicker value={toolScenario} scenarios={toolScenarios} loading={toolsLoading} disabled={busy || modelSavePending} onChange={onToolScenarioChange} />;
  const [menu, setMenu] = useState<ThreadMenuTarget | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const activeThread = threads.find(thread => thread.threadId === activeThreadId);
  function canDelete(thread: ThreadSummary) {
    return !runningIds.has(thread.threadId) && !(remoteActive && thread.threadId === activeThreadId);
  }
  function moreButton(thread: ThreadSummary) {
    return <button type="button" className="thread-more" title="更多操作" aria-label="更多操作" aria-description={thread.title || '未命名对话'}
      aria-haspopup="menu" aria-expanded={menu?.thread.threadId === thread.threadId} disabled={!canDelete(thread)}
      onClick={event => {
        const trigger = event.currentTarget;
        const { left, bottom } = trigger.getBoundingClientRect();
        setMenu(menu?.trigger === trigger ? null : { thread, trigger, x: left, y: bottom + 4 });
      }}><Ellipsis size={17} /></button>;
  }
  const history = <div className="history-list slim-scroll" aria-label="历史会话">
    {historyError && <span className="history-state history-error" role="status">{historyError}</span>}
    {historyLoading && !threads.length ? <span className="history-state">正在加载…</span> : !threads.length && !historyError ? <span className="history-state">暂无历史会话</span> : threads.map(thread =>
      <div key={thread.threadId} className={`history-row ${thread.threadId === activeThreadId ? 'active' : ''}`}
        onContextMenu={event => {
          if (!canDelete(thread)) return;
          event.preventDefault();
          const trigger = event.currentTarget.querySelector('button')!;
          const rect = trigger.getBoundingClientRect();
          setMenu({ thread, trigger, x: event.clientX || rect.left, y: event.clientY || rect.bottom });
        }}>
        <button type="button" className="history-thread" onClick={() => { closeMenu(); onThreadSelect(thread.threadId); }} title={thread.title} aria-description={runningIds.has(thread.threadId) ? '生成中' : undefined}>
          <span className="thread-title">{thread.channel === 'external' && <span className="thread-channel">外部</span>}{thread.title || '未命名对话'}</span>
          <span className="thread-time" aria-hidden="true">{runningIds.has(thread.threadId) ? '生成中' : threadTime(thread.updatedAt)}</span>
        </button>
        {moreButton(thread)}
      </div>)}
  </div>;

  return <div className="workspace-shell">
    {menu && <ThreadMenu target={menu} onClose={closeMenu} onDelete={onThreadDelete} />}
    <aside className="side-rail">
      <button className="brand" onClick={onNewConversation} aria-label="新建对话"><span className="brand-mark">AI Workspace</span></button>
      <button className="new-chat" onClick={onNewConversation}><Plus size={17} /> <span>新对话</span></button>
      <p className="history-title">历史会话</p>
      {history}
      <button className="runner-nav" type="button" onClick={() => onOpenRunner()}><Laptop size={16} /> 本机编码</button>
      <div className="rail-bottom"><span className="rail-dot" /> 云端历史</div>
    </aside>

    <main className="main-panel" ref={panel} onScroll={handleScroll}>
      <header className="topbar">
        <div><p className="eyebrow">你的 AI 工作台</p><h1>{readOnly ? '外部会话 · 只读' : showWelcome ? '开始一段新对话' : '对话中'}</h1></div>
        <div className="account-area">
          <div className="mobile-history"><span>历史</span><select aria-label="历史会话" value={activeThreadId ?? ''} onChange={(event) => event.target.value ? onThreadSelect(event.target.value) : onNewConversation()} disabled={!threads.length}><option value="">新对话</option>{threads.map((thread) => <option key={thread.threadId} value={thread.threadId}>{runningIds.has(thread.threadId) ? '生成中 · ' : thread.channel === 'external' ? '外部 · ' : ''}{thread.title || '未命名对话'}</option>)}</select>{activeThread && moreButton(activeThread)}</div>
          <div className={`sdk-badge ${unavailableMessage ? 'offline' : readOnly ? 'channel' : ''}`} title={selectedModel || badgeText}><span className="status-dot" /> {badgeText}</div>
          {user && onLogout && <div className="user-menu"><span title={user.name}>你好，{user.name}</span><button type="button" onClick={onLogout}>退出登录</button></div>}
        </div>
      </header>

      {unavailableMessage && <p className="service-status" role="status">{unavailableMessage}</p>}
      <section ref={conversation} className={`conversation ${showWelcome ? 'empty-conversation' : ''}`} aria-live="polite">
        {showWelcome ? <div className="empty-state"><h2>今天，想一起完成什么？</h2><p>从一个问题开始。这里会保留本次对话的上下文。</p><div className="suggestion-grid">{suggestions.map(({ icon: Icon, title, text }) => <button key={title} className="suggestion" onClick={() => onSend(text)} disabled={!canSend}><Icon size={18} /><strong>{title}</strong><span>{text}</span></button>)}</div></div> : isEmpty ? <ThreadPlaceholder /> : <div className="messages">{messages.map((message) => <ChatMessageItem key={message.id} message={message} runnerProposalReadOnly={readOnly} onRunnerProposalAction={onRunnerProposalAction} onOpenRunnerTask={onOpenRunner} />)}</div>}
      </section>

      <div ref={composer} className={readOnly ? 'readonly-wrap' : 'composer-wrap'}>
        {!readOnly && !isEmpty && showLatest && <button type="button" className="scroll-latest" aria-label="回到底部" title="回到底部" onClick={scrollToLatest}>
          <ArrowDown size={18} />
        </button>}
        {readOnly ? <div className="readonly-note" role="status"><strong>外部会话 · 只读</strong><p>此会话来自外部渠道，这里只能查看；要继续提问，请返回原会话。</p>{remoteActive && <p className="readonly-active">对方正在回答，页面会自动刷新。</p>}</div> : <>
          {loadingThread ? <div className="composer composer-loading" /> : <ChatComposer drafts={drafts} draftKey={activeThreadId ?? ''} busy={busy} disabled={!canSend}
            onSubmit={onSend} onStop={onStop} toolPicker={toolPicker}
            modelPicker={<div className="model-controls">
              <label className="model-picker" title={modelHint}>
                <select aria-label="模型" aria-describedby="model-hint" value={selectedModel ?? ''} onChange={(event) => onModelChange(event.target.value)}
                  disabled={busy || modelSavePending || (!status?.models?.length && !customModels.length)}>
                  {!selectedModel && <option value="" disabled>请选择模型</option>}
                  {(missingGatewayModel || missingCustomSelection) && <option value={selectedModel ?? ''} disabled>{missingCustomSelection ? '自定义模型' : selectedModel}（不可用）</option>}
                  {Boolean(status?.models?.length) && <optgroup label="服务端模型">{status?.models?.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}</optgroup>}
                  {customModels.length > 0 && <optgroup label="自定义模型">{customModels.map((model) => <option key={model.id} value={customModelId(model.id)}>{model.name}</option>)}</optgroup>}
                </select>
              </label>
              <button type="button" className="model-configure-button" aria-label="配置自定义模型" title="配置自定义模型" disabled={busy || modelSavePending} onClick={onConfigureModels}><Settings2 size={17} /></button>
            </div>} />}
          <p id="tool-scenario-hint" className={toolsWarning ? 'tool-scenario-note tool-scenario-warning' : 'sr-only'}>{toolsHint}{missingCapabilities.length > 0 && ` 当前未接入或未授权：${missingCapabilities.join('、')}；可基于你提供的信息分析。`} 切换场景会开启新对话。{toolsError && ` ${toolsError}`}</p>
          <p id="model-hint" className="sr-only">{modelHint}</p>
        </>}
      </div>
    </main>
  </div>;
}
