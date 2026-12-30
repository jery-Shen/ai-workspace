import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from 'react';
import HomeView from './views/HomeView';
import { ChatRequestError, createCustomModel, createThread, deleteCustomModel, deleteThread, followGeneration, getChatStatus, getThread, getToolScenarios, listThreads, savePreferredModel, stopGeneration, StreamDisconnectedError, streamMessage, ThreadNotFoundError, updateCustomModel, updateRunnerProposal } from './services/chatService';
import { UnauthorizedError, type AuthUser } from './services/authService';
import type { ChatDraft, ChatMessage, ChatStatus, CustomModelDraft, CustomModelsResponse, ThreadSummary, ToolScenario, ToolStep } from './types';
import { customModelId } from './services/customModels';
import CustomModelsDialog from './components/CustomModelsDialog';
import { runnerSection, updateRunnerUrl, type RunnerSection, threadFromUrl, updateThreadUrl, workspaceSelection, type HistoryMode } from './services/workspaceNavigation';

const RunnerView = lazy(() => import('./views/RunnerView'));

interface AppProps {
  user?: AuthUser;
  onLogout?: () => void;
  onUnauthorized?: () => void;
}

const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
const summaryFor = (threadId: string, title: string, modelSelection: string): ThreadSummary => ({
  threadId, title, model: modelSelection, modelSelection, createdAt: Date.now(), updatedAt: Date.now(),
});

interface ChatRun {
  controller: AbortController;
  creating?: boolean;
  runId?: string;
  messages: ChatMessage[];
  model: string;
  toolScenario: string;
}

export default function App({ user, onLogout, onUnauthorized }: AppProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Background deltas update their own snapshot without re-rendering the visible chat.
  const runs = useRef(new Map<string, ChatRun>());
  const [localRuns, setLocalRuns] = useState(new Set<string>());
  const [status, setStatus] = useState<ChatStatus | null>(null);
  const settingsVersion = useRef(0);
  const [statusError, setStatusError] = useState<string | null>(null);
  // Follow the server preference until a user choice or a conversation pins the model.
  const [pinnedModel, setPinnedModel] = useState<string | null>(null);
  const [modelsDialogOpen, setModelsDialogOpen] = useState(false);
  const [section, setSection] = useState(runnerSection);
  const threadSelection = workspaceSelection(user?.id, 'thread');
  const initialThread = useRef(threadFromUrl());
  const [loadingThreadId, setLoadingThreadId] = useState(() => threadFromUrl() || threadSelection.read() || null);
  const [runnerTaskId, setRunnerTaskId] = useState<string | null>(null);
  const drafts = useRef(new Map<string, ChatDraft>()).current;

  useEffect(() => {
    const syncSection = () => {
      const next = runnerSection();
      if (next) updateRunnerUrl(next, 'replace');
      setSection(next);
      if (!next) setRunnerTaskId(null);
      setModelsDialogOpen(false);
    };
    syncSection();
    window.addEventListener('hashchange', syncSection);
    window.addEventListener('popstate', syncSection);
    return () => {
      window.removeEventListener('hashchange', syncSection);
      window.removeEventListener('popstate', syncSection);
    };
  }, []);

  const [modelSavePending, setModelSavePending] = useState(false);
  const [toolScenario, setToolScenario] = useState('auto');
  const [toolScenarios, setToolScenarios] = useState<ToolScenario[]>([]);
  const [toolsLoading, setToolsLoading] = useState(true);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [activeRecoveredThread, setActiveRecoveredThread] = useState<{ id: string; runId?: string } | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const threadId = useRef<string | null>(null);
  const runningIds = new Set(localRuns);
  for (const thread of threads) if (thread.generating) runningIds.add(thread.threadId);
  if (activeRecoveredThread?.runId) runningIds.add(activeRecoveredThread.id);
  const busy = Boolean(activeRecoveredThread?.runId) || (threadId.current !== null && localRuns.has(threadId.current));
  const preferenceRequest = useRef<AbortController | null>(null);
  const historyRequest = useRef(0);
  const conversationIntent = useRef(0);
  // A list refresh or a detail request can finish after its thread has been deleted.
  const deletedThreads = useRef(new Set<string>());

  const enabledModels = status?.models ?? [];
  const customModels = status?.customModels ?? [];
  const defaultModel = enabledModels.find((item) => item.id === status?.model)?.id
    ?? (customModels.some((item) => customModelId(item.id) === status?.model) ? status?.model : null)
    ?? enabledModels[0]?.id ?? null;
  const selectedModel = pinnedModel ?? defaultModel;
  const selectedCustomModel = customModels.find((model) => customModelId(model.id) === selectedModel);
  const missingCustomSelection = Boolean(selectedModel?.startsWith('custom:') && !selectedCustomModel);
  const missingToolScenario = !toolsLoading && toolScenario !== 'auto' && toolScenario !== 'none' && !toolScenarios.some((item) => item.id === toolScenario);
  const canSend = !loadingThreadId && !readOnly && !missingToolScenario && (!activeRecoveredThread || busy) && Boolean(selectedCustomModel || (status?.available && selectedModel && enabledModels.some((model) => model.id === selectedModel)));

  useEffect(() => {
    const controller = new AbortController();
    const version = settingsVersion.current;
    function applyStatus(nextStatus: ChatStatus) {
      if (controller.signal.aborted) return;
      // An edit or new selection can finish before either status response.
      const changed = version !== settingsVersion.current;
      setStatus(current => changed && current ? {
        ...nextStatus, customModels: current.customModels, model: current.model || nextStatus.model,
        available: nextStatus.available || Boolean(current.customModels?.some(item => customModelId(item.id) === current.model)),
      } : nextStatus);
      setStatusError(null);
    }
    getChatStatus(controller.signal).then(async initial => {
      if (controller.signal.aborted) return;
      applyStatus(initial);
      if (initial.refreshing) applyStatus(await getChatStatus(controller.signal, true));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else {
        setStatus(current => current?.refreshing ? { ...current, refreshing: false } : current);
        setStatusError(error instanceof Error ? error.message : '无法获取服务状态');
      }
    });
    return () => controller.abort();
  }, [onUnauthorized, user?.id]);

  useEffect(() => {
    const controller = new AbortController();
    getToolScenarios(controller.signal).then((scenarios) => {
      if (controller.signal.aborted) return;
      setToolScenarios(scenarios);
      setToolsError(null);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else setToolsError(error instanceof Error ? error.message : '无法获取工具场景');
    }).finally(() => { if (!controller.signal.aborted) setToolsLoading(false); });
    return () => controller.abort();
  }, [onUnauthorized]);

  function handleToolScenarioChange(value: string) {
    if (busy || modelSavePending || value === toolScenario || !['auto', 'none', ...toolScenarios.map((item) => item.id)].includes(value)) return;
    resetThread('push');
    setToolScenario(value);
  }

  function refreshThreads(signal?: AbortSignal) {
    const request = ++historyRequest.current;
    setHistoryError(null);
    return listThreads(signal).then((items) => {
      if (signal?.aborted || request !== historyRequest.current) return [];
      const nextThreads = items.filter(thread => !deletedThreads.current.has(thread.threadId));
      // The server omits new threads until it has saved their first question.
      const listed = new Set(nextThreads.map(thread => thread.threadId));
      const running = new Set(runs.current.keys());
      setThreads(current => [...current.filter(({ threadId }) => running.has(threadId) && !listed.has(threadId)), ...nextThreads]);
      return nextThreads;
    }).catch((error: unknown) => {
      if (signal?.aborted || request !== historyRequest.current) return [];
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else setHistoryError(error instanceof Error ? error.message : '无法获取历史会话');
      return [];
    }).finally(() => { if (!signal?.aborted) setHistoryLoading(false); });
  }

  useEffect(() => {
    const controller = new AbortController();
    const initialIntent = conversationIntent.current;
    const linked = initialThread.current;
    const history = refreshThreads(controller.signal);
    // A deep link can load independently of the sidebar, even if listing history is slow.
    if (linked) void selectThread(linked, controller.signal, 'replace');
    else void history.then(async (nextThreads) => {
      if (controller.signal.aborted || conversationIntent.current !== initialIntent) return;
      // An empty selection means the user explicitly started a new chat.
      const saved = threadSelection.read();
      if (saved === '') return;
      const target = nextThreads.find(item => item.threadId === saved) ?? nextThreads[0];
      if (target) await selectThread(target.threadId, controller.signal, 'replace');
      else setLoadingThreadId(null);
    });
    return () => controller.abort();
  // Initial restoration must run only once; later changes are user actions.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const restoreLocation = useEffectEvent(() => {
    if (runnerSection()) return;
    const id = threadFromUrl();
    if (id) void selectThread(id, undefined, 'replace');
    else resetThread();
  });

  useEffect(() => {
    const navigate = () => restoreLocation();
    window.addEventListener('popstate', navigate);
    return () => window.removeEventListener('popstate', navigate);
  }, []);

  // Conversations started from external channels appear here while the page is open.
  useEffect(() => {
    const timer = window.setInterval(() => { void refreshThreads(); }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!activeRecoveredThread) return;
    const { id, runId } = activeRecoveredThread;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && threadId.current === id;
    let timer: number;

    async function follow() {
      if (!runId) return refresh();
      // Each subscription starts with a full replay. Replace the checkpoint, then append live deltas.
      let content = '';
      const steps: ToolStep[] = [];
      const started = Date.now();
      try {
        await followGeneration(id, runId, event => {
          if (!current()) return;
          if (event.type === 'delta') content += event.content;
          else if (event.type === 'tool') {
            const { step, label, status, durationMs } = event;
            if (step > steps.length + 1) return;
            steps[step - 1] = { step, label, status, durationMs };
          } else return;
          const patch = { content, steps: [...steps], pending: true, streamingText: event.type === 'delta' && !!content };
          setMessages(previous => {
            const last = previous.at(-1);
            return last?.role === 'assistant'
              ? [...previous.slice(0, -1), { ...last, ...patch }]
              : [...previous, { id: runId + '-answer', role: 'assistant', createdAt: started, ...patch }];
          });
        }, signal);
      } catch (error) {
        if (!current()) return;
        if (error instanceof UnauthorizedError) { onUnauthorized?.(); return; }
      }
      // The persisted result includes notices, interrupted tools and any Runner card.
      if (current()) await refresh();
    }

    async function refresh() {
      try {
        const detail = await getThread(id, signal);
        if (!current()) return;
        if (!runId && detail.messages.length && !detail.channel) {
          setPinnedModel(detail.modelSelection || detail.model);
          setToolScenario(detail.toolScenario || 'auto');
        }
        if (!detail.active) {
          setMessages(detail.messages);
          setActiveRecoveredThread(null);
          void refreshThreads();
          return;
        }
        if (!runId || detail.activeRunId !== runId) {
          setMessages(detail.messages);
          if (detail.activeRunId !== runId) {
            setActiveRecoveredThread({ id, runId: detail.activeRunId });
            return;
          }
        } else {
          // A different worker may only have the last saved checkpoint.
          const checkpoint = detail.messages.at(-1);
          if (checkpoint?.role === 'assistant') setMessages(previous => {
            const last = previous.at(-1);
            return last?.role === 'assistant' && last.content.length >= checkpoint.content.length
              ? previous : detail.messages;
          });
        }
      } catch (error) {
        if (!current()) return;
        if (error instanceof UnauthorizedError) { onUnauthorized?.(); return; }
        if (error instanceof ThreadNotFoundError) {
          resetThread();
          setHistoryError(error.message);
          return;
        }
      }
      timer = window.setTimeout(follow, 1500);
    }
    if (runId) void follow();
    else timer = window.setTimeout(refresh, 1500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [activeRecoveredThread, onUnauthorized]);

  useEffect(() => () => {
    historyRequest.current += 1;
    for (const run of runs.current.values()) run.controller.abort();
    runs.current.clear();
    preferenceRequest.current?.abort();
  }, []);

  function activateThread(id: string | null, mode: HistoryMode = 'replace') {
    threadId.current = id;
    setLoadingThreadId(null);
    if (id === null && ['api-integration', 'defect-fix', 'task-development'].includes(toolScenario)) setToolScenario('auto');
    const savedId = id && runs.current.get(id)?.creating ? null : id;
    threadSelection.save(savedId ?? '');
    if (!runnerSection()) updateThreadUrl(savedId, mode);
  }

  function resetThread(mode: HistoryMode = 'replace') {
    conversationIntent.current += 1;
    activateThread(null, mode);
    if (pinnedModel && !selectedCustomModel && !enabledModels.some((item) => item.id === pinnedModel)) setPinnedModel(null);
    setActiveRecoveredThread(null);
    setReadOnly(false);
    setMessages([]);
  }

  function handleNewConversation() {
    resetThread('push');
  }

  async function selectThread(id: string, signal?: AbortSignal, mode: HistoryMode = 'push') {
    const intent = ++conversationIntent.current;
    if (id === threadId.current) {
      setLoadingThreadId(null);
      return;
    }
    setHistoryError(null);
    const run = runs.current.get(id);
    if (run) {
      activateThread(id, mode);
      setMessages(run.messages);
      setPinnedModel(run.model);
      setToolScenario(run.toolScenario);
      setReadOnly(false);
      setActiveRecoveredThread(null);
      return;
    }
    try {
      if (deletedThreads.current.has(id)) throw new ThreadNotFoundError();
      if (!threadId.current || mode === 'replace') setLoadingThreadId(id);
      const detail = await getThread(id, signal);
      if (signal?.aborted || conversationIntent.current !== intent) return;
      if (deletedThreads.current.has(id) || (!detail.messages.length && !detail.active)) throw new ThreadNotFoundError();
      activateThread(detail.threadId, mode);
      setMessages(detail.messages.length ? detail.messages : [
        { id: 'starting', role: 'assistant', content: '', pending: true, createdAt: Date.now() },
      ]);
      setPinnedModel(detail.modelSelection || detail.model);
      setToolScenario(detail.toolScenario || 'auto');
      setReadOnly(detail.channel === 'external');
      setActiveRecoveredThread(detail.active ? { id, runId: detail.activeRunId } : null);
    } catch (error) {
      if (signal?.aborted || conversationIntent.current !== intent) return;
      setLoadingThreadId(null);
      if (error instanceof UnauthorizedError) { onUnauthorized?.(); return; }
      if (mode === 'replace') {
        if (error instanceof ThreadNotFoundError) resetThread();
        else if (threadId.current && !runnerSection()) updateThreadUrl(threadId.current, 'replace');
      }
      setHistoryError(error instanceof Error ? error.message : '无法加载历史会话');
    }
  }

  async function handleThreadDelete(id: string) {
    try {
      await deleteThread(id);
    } catch (error) {
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      throw error;
    }
    drafts.delete(id);
    deletedThreads.current.add(id);
    setThreads(current => current.filter(thread => thread.threadId !== id));
    setHistoryError(null);
    if (threadId.current === id) resetThread();
  }

  function applyCustomModels(result: CustomModelsResponse) {
    settingsVersion.current += 1;
    setStatus(current => ({
      authentication: 'not_verified', ...current, customModels: result.customModels,
      model: result.model ?? current?.models?.find(item => item.id === current.model)?.id ?? '',
      available: Boolean(result.model || current?.models?.length),
    }));
  }

  function switchModel(model: string | null) {
    // A late history response must not replace a choice made in this conversation.
    conversationIntent.current += 1;
    setPinnedModel(model);
  }

  async function handleSaveCustomModel(model: CustomModelDraft, editing: boolean) {
    if (busy || modelSavePending) return;
    try {
      const result = editing ? await updateCustomModel(model.id, model) : await createCustomModel(model);
      applyCustomModels(result);
      if (!editing) switchModel(customModelId(model.id));
    } catch (error) {
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else throw error;
    }
  }

  async function handleDeleteCustomModel(id: string) {
    if (busy || modelSavePending) return;
    try {
      const result = await deleteCustomModel(id);
      applyCustomModels(result);
      if (selectedModel === customModelId(id)) switchModel(result.model);
    } catch (error) {
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else throw error;
    }
  }

  async function handleModelChange(model: string) {
    if (busy || modelSavePending || model === selectedModel || (!customModels.some((item) => customModelId(item.id) === model) && !enabledModels.some((item) => item.id === model))) return;
    switchModel(model);
    setModelSavePending(true);
    const preferenceThread = threadId.current;
    const controller = new AbortController();
    preferenceRequest.current = controller;
    try {
      const result = await savePreferredModel(model, controller.signal);
      if (!result.saved) throw new Error(result.message || '无法保存模型偏好');
      if (!controller.signal.aborted) {
        settingsVersion.current += 1;
        setStatus(current => current && { ...current, model, available: true });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else if (preferenceThread === threadId.current) {
        const notice: ChatMessage = { id: newId(), role: 'notice', content: '模型已切换，但偏好保存失败，Runner 不会同步本次切换。', createdAt: Date.now() };
        const run = preferenceThread && runs.current.get(preferenceThread);
        if (run) run.messages = [...run.messages, notice];
        setMessages(current => [...current, notice]);
      }
    } finally {
      if (preferenceRequest.current === controller) {
        preferenceRequest.current = null;
        setModelSavePending(false);
      }
    }
  }

  async function handleStop() {
    const id = threadId.current;
    if (!id) return;
    const run = runs.current.get(id);
    const runId = run?.runId ?? activeRecoveredThread?.runId;
    if (!runId) {
      run?.controller.abort('stop');
      return;
    }
    try {
      await stopGeneration(id, runId);
    } catch (error) {
      if (error instanceof UnauthorizedError) onUnauthorized?.();
      else if (threadId.current === id) setHistoryError('未能停止生成，请重试。');
    }
  }

  function navigateRunner(next: RunnerSection) {
    updateRunnerUrl(next, 'push');
    setSection(next);
  }

  function openRunnerTask(taskId?: string) {
    setRunnerTaskId(taskId ?? null);
    navigateRunner(taskId ? '/runner-history' : '/runner-home');
  }

  function returnToChat() {
    const id = threadId.current;
    updateThreadUrl(id && !runs.current.get(id)?.creating ? id : null, 'push');
    setRunnerTaskId(null);
    setSection(null);
  }

  async function handleRunnerProposalAction(proposalId: string, action: 'confirm' | 'cancel') {
    const currentThreadId = threadId.current;
    if (!currentThreadId) return;
    try {
      const runnerCard = await updateRunnerProposal(currentThreadId, proposalId, action);
      // The user may have changed conversations while this request was in flight.
      if (threadId.current !== currentThreadId) return;
      setMessages((current) => current.map((message) => message.runnerCard?.kind === 'proposal' && message.runnerCard.id === proposalId
        ? { ...message, runnerCard } : message));
      const run = runs.current.get(currentThreadId);
      if (run) run.messages = run.messages.map((message) => message.runnerCard?.kind === 'proposal' && message.runnerCard.id === proposalId
        ? { ...message, runnerCard } : message);
    } catch (error) {
      if (error instanceof UnauthorizedError) { onUnauthorized?.(); return; }
      throw error;
    }
  }

  async function handleSend(text: string, files?: File[]) {
    const existingId = threadId.current;
    const model = selectedModel;
    if (!canSend || activeRecoveredThread || !model || (existingId && runs.current.has(existingId))) return;
    setBackgroundError(null);
    conversationIntent.current += 1;
    setPinnedModel(model);
    const controller = new AbortController();
    const userMessage: ChatMessage = { id: newId(), role: 'user', content: text, files, createdAt: Date.now() };
    const assistant: ChatMessage = { id: newId(), role: 'assistant', content: '', createdAt: Date.now(), pending: true };
    const run: ChatRun = { controller, messages: [...messages, userMessage, assistant], model, toolScenario };
    // Make a new chat selectable even before POST /threads returns its server ID.
    const initialId = existingId ?? newId();
    let id = initialId;
    if (!existingId) {
      run.creating = true;
      const summary = summaryFor(id, text || '[图片]', model);
      setThreads(current => [summary, ...current]);
      threadId.current = id;
    }
    runs.current.set(id, run);
    setLocalRuns(new Set(runs.current.keys()));
    setMessages(run.messages);

    const steps: ToolStep[] = [];
    function finishProgress() {
      return {
        pending: false,
        elapsedMs: Date.now() - assistant.createdAt,
        steps: steps.map((step): ToolStep => step.status === 'running' ? { ...step, status: 'interrupted' } : step),
      };
    }
    function updateAssistant(patch: Partial<ChatMessage>) {
      run.messages = run.messages.map(item => item.id === assistant.id ? { ...item, ...patch } : item);
      if (threadId.current === id) setMessages(run.messages);
    }

    try {
      if (!existingId) {
        const created = await createThread(controller.signal);
        controller.signal.throwIfAborted();
        runs.current.delete(initialId);
        id = created;
        run.creating = false;
        runs.current.set(id, run);
        const draft = drafts.get(initialId);
        if (draft) {
          drafts.set(created, draft);
          drafts.delete(initialId);
        }
        if (threadId.current === initialId) activateThread(created);
        setLocalRuns(new Set(runs.current.keys()));
        setThreads(current => current.map(item => item.threadId === initialId ? { ...item, threadId: created } : item));
      }
      let content = '';
      const streamArgs = [id, text, (event: import('./types').StreamEvent) => {
        if (runs.current.get(id) !== run || controller.signal.aborted) return;
        if (event.type === 'run') {
          run.runId = event.runId;
        } else if (event.type === 'delta') {
          content += event.content;
          updateAssistant({ content, streamingText: true });
        } else if (event.type === 'tool') {
          const { step, label, status, durationMs } = event;
          if (step > steps.length + 1) return;
          steps[step - 1] = { step, label, status, durationMs };
          updateAssistant({ steps: [...steps], streamingText: false });
        } else if (event.type === 'done') {
          if (event.runnerCard) {
            if (event.runnerCard.kind === 'proposal') {
              run.messages = run.messages.map((item) => item.runnerCard?.kind === 'proposal' && item.runnerCard.state === 'pending'
                ? { ...item, runnerCard: { ...item.runnerCard, state: 'superseded' } } : item);
              if (threadId.current === id) setMessages(run.messages);
            }
            updateAssistant({ runnerCard: event.runnerCard });
          }
        } else if (event.type === 'error') throw new ChatRequestError(event.message, event.contextPreserved);
      }, controller.signal, model] as const;
      if (files?.length) await streamMessage(...streamArgs, toolScenario, files);
      else if (toolScenario !== 'auto') await streamMessage(...streamArgs, toolScenario);
      else await streamMessage(...streamArgs);
      controller.signal.throwIfAborted();
      updateAssistant(finishProgress());
    } catch (error) {
      if (runs.current.get(id) !== run) return;
      if (error instanceof UnauthorizedError) { onUnauthorized?.(); return; }
      const creationFailed = !existingId && id === initialId;
      if (error instanceof StreamDisconnectedError && !controller.signal.aborted && !creationFailed) {
        if (threadId.current === id) setActiveRecoveredThread({ id, runId: run.runId });
        return;
      }
      if (creationFailed) setThreads(current => current.filter(item => item.threadId !== initialId));
      const contextPreserved = controller.signal.aborted || (error instanceof ChatRequestError && error.contextPreserved);
      const message = controller.signal.aborted ? (creationFailed ? '已停止生成。' : '已停止生成，已保留会话上下文，可继续提问。') : error instanceof Error ? error.message : '出现未知错误';
      if (threadId.current === id) {
        const next = run.messages.flatMap((item) => item.id !== assistant.id ? [item] : contextPreserved && !item.content && !steps.length ? []
          : [{ ...item, ...finishProgress(), interrupted: true, content: item.content || (steps.length ? '' : message), error: !contextPreserved }]);
        setMessages([...next, { id: newId(), role: 'notice', content: contextPreserved ? message : `${message} 为避免上下文不一致，下一次提问将使用新的对话。`, createdAt: Date.now() }]);
        if (!contextPreserved || creationFailed) activateThread(null);
      } else if (creationFailed && !controller.signal.aborted) {
        setBackgroundError(`未能创建会话「${text.slice(0, 30)}」：${message}`);
      }
    } finally {
      if (runs.current.get(id) === run) {
        runs.current.delete(id);
        setLocalRuns(new Set(runs.current.keys()));
        void refreshThreads();
      }
    }
  }

  return <>
    {backgroundError && <p className="service-status" role="alert">{backgroundError}</p>}
    {modelsDialogOpen && <CustomModelsDialog models={customModels} onSave={handleSaveCustomModel} onDelete={handleDeleteCustomModel} onClose={() => setModelsDialogOpen(false)} />}
    {section ? <Suspense fallback={<main className="login-shell"><p className="auth-loading" role="status">正在加载本机编码…</p></main>}>
      <RunnerView section={section} onNavigate={navigateRunner} userId={user?.id} onBack={returnToChat} onUnauthorized={onUnauthorized} selectedTaskId={runnerTaskId} />
    </Suspense> : <HomeView drafts={drafts} toolScenario={toolScenario} toolScenarios={toolScenarios} toolsLoading={toolsLoading} toolsError={toolsError} missingToolScenario={missingToolScenario} onToolScenarioChange={handleToolScenarioChange} messages={messages} busy={busy} status={status} statusError={statusError} selectedModel={selectedModel} customModels={customModels} customSelected={Boolean(selectedCustomModel)} missingCustomSelection={missingCustomSelection} onConfigureModels={() => setModelsDialogOpen(true)} modelSavePending={modelSavePending} canSend={canSend} readOnly={readOnly} remoteActive={activeRecoveredThread !== null} onModelChange={handleModelChange} onSend={handleSend} onStop={handleStop} onNewConversation={handleNewConversation} threads={threads} runningIds={runningIds} activeThreadId={loadingThreadId ?? threadId.current} loadingThread={Boolean(loadingThreadId)} historyLoading={historyLoading} historyError={historyError} onThreadSelect={selectThread} onThreadDelete={handleThreadDelete} onRunnerProposalAction={handleRunnerProposalAction} user={user} onLogout={onLogout} onOpenRunner={openRunnerTask} />}
  </>;
}
