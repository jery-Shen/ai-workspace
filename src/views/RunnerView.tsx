import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { addFiles, attachments, emptyDraft, pasteImages, type ImageDraft } from '../services/imageAttachments';
import { workspaceSelection, type RunnerSection } from '../services/workspaceNavigation';
import { ArrowLeft, ArrowUp, Check, CircleCheck, RotateCcw, SquarePen, ChevronDown, Copy, FolderClosed, GitBranch, History, ImagePlus, Laptop, ShieldCheck, LayoutDashboard, Plus, Search, Square, SquareTerminal, Trash2, Workflow, Wrench, X } from 'lucide-react';
import { createPairing, createRunnerTask, getRunnerTaskEvents, isMcpToolName, listManagedTools, listRunnerDevices, listRunnerHandoffs, listRunnerTasks, readableRunnerToolName, removeRunnerDevice, respondRunnerApproval, sendRunnerMessage, stopRunnerTask, withdrawRunnerMessage, type ManagedTool, type Handoff, type Pairing, type RunnerDevice, type RunnerEvent, type RunnerMode, type RunnerRepo, type RunnerTask, type RunnerTool } from '../services/runnerService';
import { UnauthorizedError } from '../services/authService';
import RunnerTranscript from '../components/RunnerTranscript';
import RunnerQuickCommands from '../components/RunnerQuickCommands';
import { AutoEditNotice, autoEditAction, editNotice, runnerModeNames as modeNames } from '../components/RunnerAuthorization';
import RunnerToolManager from '../components/RunnerToolManager';
import RunnerHandoffDialog from '../components/RunnerHandoffDialog';
import RunnerHandoffList from '../components/RunnerHandoffList';
import './RunnerView.css';

interface RunnerViewProps {
  onBack: () => void;
  onUnauthorized?: () => void;
  selectedTaskId?: string | null;
  userId?: string;
  section: RunnerSection;
  onNavigate: (section: RunnerSection) => void;
}
type RunnerPanel = 'devices' | 'projects' | 'handoffs' | null;
const activeStatuses = new Set<RunnerTask['status']>(['queued', 'running', 'waiting_approval', 'stopping']);
const terminalStatuses = new Set<RunnerTask['status']>(['completed', 'failed', 'cancelled']);
const imagePrompt = '请根据附图继续处理此任务。';

function maxConcurrency(device?: RunnerDevice) { return device?.maxConcurrency ?? 1; }
function activeTaskCount(tasks: RunnerTask[], deviceId: string) {
  return tasks.filter((task) => task.deviceId === deviceId && activeStatuses.has(task.status)).length;
}

function ImagePreview({ file, remove, disabled }: { file: File; remove: () => void; disabled: boolean }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return <div className="runner-image-preview">
    {url && <img src={url} alt={file.name} />}
    <button type="button" disabled={disabled} aria-label={`移除图片 ${file.name}`} onClick={remove}><Trash2 size={13} /></button>
  </div>;
}

function ImagePicker({ draft, update, disabled, supported }: {
  draft: ImageDraft; update: (change: (draft: ImageDraft) => ImageDraft) => void; disabled: boolean; supported: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const error = draft.error || (draft.files.length && !supported ? '当前后端不支持图片输入，请更新并重启工作台后端。' : '');
  return <div className="runner-image-picker">
    <input hidden ref={input} className="runner-image-input" type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={disabled} onChange={(event) => {
      const files = Array.from(event.currentTarget.files ?? []);
      update((current) => addFiles(current, files));
      event.currentTarget.value = '';
    }} />
    <div className="runner-image-actions">
      <button type="button" className="runner-image-button" aria-label="添加图片" title="添加图片，可直接粘贴截图，最多 4 张，合计 4 MiB" onClick={() => input.current?.click()} disabled={disabled}><ImagePlus size={17} /><span>添加图片</span></button>
      <span>可直接粘贴截图，最多 4 张，合计 4 MiB。</span>
    </div>
    {draft.files.length > 0 && <div className="runner-image-previews" aria-label="待发送图片">
      {draft.files.map((file, i) => <ImagePreview key={i} file={file} disabled={disabled}
        remove={() => update((current) => ({ files: current.files.filter((_, index) => index !== i) }))} />)}
    </div>}
    {error ? <p className="runner-image-error" role="alert">{error}</p> : draft.files.length > 0 && <p className="runner-image-note">图片仅本轮有效，请使用支持图片的模型。</p>}
  </div>;
}

function replaceWithCommand(input: HTMLTextAreaElement | null, prompt: string, update: (value: string) => void) {
  if (!input || input.disabled) return;
  if (input.value.trim() && !window.confirm('输入框已有文字，确定用快捷指令覆盖吗？')) {
    input.focus();
    return;
  }
  input.setRangeText(prompt, 0, input.value.length, 'end');
  update(input.value);
  input.focus();
}

function RunnerDialog({ title, className, onClose, children, busy = false }: {
  title: string; className: string; onClose: () => void; children: ReactNode; busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={`runner-dialog ${className}`} aria-label={title}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <button className="runner-icon runner-close" type="button" aria-label={`关闭${title}`} disabled={busy} onClick={onClose}><X size={18} /></button>
    {children}
  </dialog>;
}

function PairingCode({ pairing }: { pairing: Pairing }) {
  const [feedback, setFeedback] = useState<{ copied: boolean } | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 2500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(pairing.code);
      setFeedback({ copied: true });
    } catch {
      setFeedback({ copied: false });
    }
  }

  return <div className="pairing-code">
    <code>{pairing.code}</code>
    <button type="button" aria-label="复制配对码" onClick={copy}><Copy size={15} /></button>
    <span>有效至 {formatDate(pairing.expiresAt)}</span>
    <div className="runner-pairing-toast" role="status">
      {feedback && <div>{feedback.copied ? '配对码已复制' : '复制失败，请手动复制配对码'}</div>}
    </div>
  </div>;
}

interface SavedDispatch { mode: RunnerMode; repos: Record<string, string>; toolIds: string[]; managedToolIds: string[]; }
const savedKey = 'runner.dispatch';

function loadSaved(): SavedDispatch {
  const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  try {
    const saved = JSON.parse(localStorage.getItem(savedKey) ?? '{}') as Partial<SavedDispatch>;
    return {
      mode: saved.mode === 'edit' || saved.mode === 'autoEdit' ? saved.mode : 'plan',
      repos: Object.fromEntries(Object.entries(saved.repos ?? {}).filter(([, id]) => typeof id === 'string')),
      toolIds: ids(saved.toolIds), managedToolIds: ids(saved.managedToolIds),
    };
  } catch { return { mode: 'plan', repos: {}, toolIds: [], managedToolIds: [] }; }
}

function toolOption(tool: ManagedTool, selected: boolean, toggle: () => void) {
  return <label key={tool.id}>
    <input type="checkbox" checked={selected} onChange={toggle} />
    {tool.name}
  </label>;
}

function RunnerNotice() {
  return <p className="runner-notice" role="note">SDK 和 Git worktree 不提供沙箱隔离。任务记录仅在本次工作台运行期间保留。工作台会将任务所需的代码发送给所选模型服务，请仅使用可信模型。</p>;
}

function ProjectLogo({ deviceId, repo, name }: { deviceId: string; repo?: RunnerRepo; name: string }) {
  const [failed, setFailed] = useState('');
  const src = repo?.iconVersion && '/api/runner/devices/' + encodeURIComponent(deviceId) + '/project-icon?' + new URLSearchParams({ repoId: repo.id, v: repo.iconVersion });
  return src && failed !== src ? <img className="runner-project-logo" src={src} alt="" onError={() => setFailed(src)} />
    : <b className="runner-project-logo" aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase()}</b>;
}

function ProjectPicker({ devices, deviceId, repoId, onPick, onClose }: {
  devices: RunnerDevice[]; deviceId: string; repoId: string;
  onPick: (deviceId: string, repoId: string) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const keyword = query.trim().toLowerCase();
  const projects = devices.flatMap(device => device.repos.map(repo => ({
    device, repo, key: JSON.stringify([device.id, repo.id]), current: device.id === deviceId && repo.id === repoId,
  }))).filter(({ device, repo }) => [device.name, repo.name, repo.id].some(value => value.toLowerCase().includes(keyword)))
    .sort((a, b) => Number(b.current) - Number(a.current));
  const index = Math.max(0, projects.findIndex(project => project.key === highlight));
  const active = projects[index];
  useLayoutEffect(() => { search.current?.focus(); }, []);
  useLayoutEffect(() => {
    document.getElementById(`runner-choice-${index}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [index, query]);

  return <RunnerDialog className="runner-project-dialog" title="选择项目" onClose={onClose}>
    <div className="runner-project-search"><Search size={17} />
      <input ref={search} role="combobox" aria-label="搜索项目" placeholder="搜索项目或设备…" aria-expanded="true"
        aria-controls="runner-project-list" aria-activedescendant={active && `runner-choice-${index}`}
        value={query} onChange={event => { setQuery(event.target.value); setHighlight(''); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Backspace' && !query && !event.repeat) { event.preventDefault(); onClose(); }
          if (!active) return;
          if (event.key === 'Enter' && !event.repeat) {
            event.preventDefault();
            onPick(active.device.id, active.repo.id);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setHighlight(projects[(index + step + projects.length) % projects.length].key);
          }
        }} />
    </div>
    <h3>项目</h3>
    <ul id="runner-project-list" role="listbox" aria-label="项目">
      {projects.map(({ device, repo, key, current }, i) => <li key={key} id={`runner-choice-${i}`} role="option"
        aria-selected={index === i} onPointerMove={() => setHighlight(key)} onClick={() => onPick(device.id, repo.id)}>
        <ProjectLogo deviceId={device.id} repo={repo} name={repo.name} /><div><strong>{repo.name}</strong>
          <small>{current && '当前 · '}{device.name} · {device.online ? '在线' : '离线'}{repo.name !== repo.id && ` · ${repo.id}`}</small>
        </div>
        {current && <Check size={16} />}
      </li>)}
    </ul>
    {!projects.length && <p role="status">没有匹配的项目</p>}
  </RunnerDialog>;
}

const historyWidthKey = 'runner.historyWidth';
const minHistoryWidth = 224;

function HistorySidebar({ open, children }: { open: boolean; children: ReactNode }) {
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState<number | null>(() => {
    try {
      const value = Number(localStorage.getItem(historyWidthKey));
      return Number.isFinite(value) && value >= minHistoryWidth ? value : null;
    } catch { return null; }
  });
  const drag = useRef<{ id: number; offset: number; initial: number | null } | null>(null);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const maxWidth = Math.max(minHistoryWidth, Math.min(560, viewport - 480));
  const clamp = (value: number) => Math.round(Math.max(minHistoryWidth, Math.min(maxWidth, value)));
  const width = clamp(preferred ?? Math.min(332, Math.max(252, viewport * 0.21)));
  function save(value: number | null) {
    setPreferred(value);
    try {
      if (value === null) localStorage.removeItem(historyWidthKey);
      else localStorage.setItem(historyWidthKey, String(value));
    } catch { /* Keep the width for this visit when storage is unavailable. */ }
  }

  return <aside className="runner-task-list" data-open={open} aria-label="执行记录"
    style={{ '--history-width': `${width}px` } as CSSProperties}>
    {children}
    <div className="runner-resizer" role="separator" tabIndex={0} aria-label="执行记录宽度" aria-orientation="vertical"
      aria-valuemin={minHistoryWidth} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={`${width} 像素`}
      title="拖动调整宽度，双击恢复默认"
      onDoubleClick={() => save(null)}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        save(clamp(width + (event.key === 'ArrowLeft' ? -10 : 10)));
      }}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, offset: event.clientX - width, initial: preferred };
      }}
      onPointerMove={event => {
        if (drag.current?.id === event.pointerId) setPreferred(clamp(event.clientX - drag.current.offset));
      }}
      onPointerUp={event => {
        if (drag.current?.id !== event.pointerId) return;
        const next = clamp(event.clientX - drag.current.offset);
        if (next !== width || preferred !== drag.current.initial) save(next);
        drag.current = null;
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id !== event.pointerId) return;
        setPreferred(drag.current.initial);
        drag.current = null;
      }} />
  </aside>;
}

function TaskHistory({ tasks, devices, loading, currentId, onSelect, userId, startTask, dispatching, open, setOpen }: {
  tasks: RunnerTask[]; devices: RunnerDevice[]; loading: boolean; currentId: string | null; onSelect: (id: string) => void;
  userId?: string; startTask: () => void; dispatching: boolean; open: boolean; setOpen: (value: boolean) => void;
}) {
  const storageKey = `runner.done:${userId}`;
  const [done, setDone] = useState<Record<string, RunnerTask['updatedAt']>>(() => {
    try {
      const saved = userId && JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch { return {}; }
  });
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const keyword = query.trim().toLowerCase();
  const groups = ['已完成', '工作中', '已搞定'] as const;
  const rows = tasks.flatMap(task => {
    const owner = devices.find(item => item.id === task.deviceId);
    const repo = owner?.repos.find(item => item.id === task.repoId);
    const name = repo?.name ?? task.repoId;
    const device = owner?.name ?? task.deviceId;
    const group = activeStatuses.has(task.status) ? '工作中' : done[task.id] === task.updatedAt ? '已搞定' : '已完成';
    if (keyword && ![task.prompt, name, task.repoId, device, group, statusText(task.status)]
      .some(value => value.toLowerCase().includes(keyword))) return [];
    return [{ task, name, repo, device, group }];
  });

  function toggleDone(task: RunnerTask) {
    const next = { ...done };
    if (done[task.id] === task.updatedAt) delete next[task.id];
    else next[task.id] = task.updatedAt;
    setDone(next);
    if (userId) {
      try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Keep this session's marks. */ }
    }
  }

  return <>
    <div className="runner-list-actions">
      <label className="runner-task-search"><Search size={15} />
        <input type="search" aria-label="搜索任务" placeholder="搜索任务" value={query} onFocus={() => setOpen(true)}
          onChange={event => { setQuery(event.target.value); setOpen(true); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') setQuery('');
            if (event.key === 'Enter') {
              const first = groups.map(group => rows.find(row => row.group === group)).find(Boolean);
              if (first) onSelect(first.task.id);
            }
          }} />
      </label>
      <button type="button" className="runner-icon runner-list-toggle" aria-expanded={open} aria-label={`任务列表 (${tasks.length})`}
        aria-controls="runner-history-list" onClick={() => setOpen(!open)}><History size={16} /><ChevronDown size={13} /></button>
      <button type="button" className="runner-icon runner-new-task" aria-label="新建任务" title="新建任务" onClick={startTask} disabled={dispatching}><SquarePen size={17} /></button>
    </div>
    <div className="runner-history-scroll" id="runner-history-list">
      {!rows.length && <p>{loading ? '正在加载…' : keyword ? '没有匹配的任务' : '暂无执行记录'}</p>}
      {groups.map(group => {
        const items = rows.filter(row => row.group === group);
        if (!items.length) return null;
        const expanded = !!keyword || !collapsed.includes(group);
        return <section key={group} aria-label={group}>
          <button type="button" className="runner-group-heading" aria-expanded={expanded} disabled={!!keyword}
            onClick={() => setCollapsed(current => expanded ? [...current, group] : current.filter(item => item !== group))}>
            {group}<span>{items.length}</span><ChevronDown size={13} />
          </button>
          {expanded && <ul>{items.map(({ task, name, repo, device }) => <li key={task.id}>
            <button type="button" className="runner-history-item" aria-current={task.id === currentId ? 'true' : undefined} onClick={() => onSelect(task.id)}>
              <small><ProjectLogo deviceId={task.deviceId} repo={repo} name={name} /><span title={name}>{name}</span>
                <time title={formatDate(task.updatedAt)}>{formatTaskTime(task.updatedAt)}</time>
              </small>
              <strong title={task.prompt}>{task.prompt}</strong>
              <small><Laptop size={13} /><span title={device}>{device}</span>
                <span className={`runner-status ${task.status}`}>{statusText(task.status)}</span>
              </small>
            </button>
            {group !== '工作中' && <button type="button" className="runner-icon runner-mark-done"
              title={group === '已搞定' ? '移回已完成' : '标为已搞定'} aria-label={group === '已搞定' ? '移回已完成' : '标为已搞定'}
              onClick={() => toggleDone(task)}>{group === '已搞定' ? <RotateCcw size={15} /> : <CircleCheck size={15} />}</button>}
          </li>)}</ul>}
        </section>;
      })}
    </div>
  </>;
}

function formatTaskTime(value: string | number) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

export default function RunnerView({ onBack, onUnauthorized, selectedTaskId: requestedTaskId = null, userId, section, onNavigate }: RunnerViewProps) {
  const creating = section === '/runner-home';
  const content = useRef<HTMLDivElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const taskSelection = workspaceSelection(userId, 'task');
  const [devices, setDevices] = useState<RunnerDevice[]>([]);
  const [tasks, setTasks] = useState<RunnerTask[]>([]);
  const [handoffs, setHandoffs] = useState<Handoff[]>([]);
  const [handoffsError, setHandoffsError] = useState('');
  const [handoffTask, setHandoffTask] = useState<RunnerTask | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [selectedRepoId, setSelectedRepoId] = useState('');
  const dispatchInput = useRef<HTMLTextAreaElement>(null);
  const [prompt, setPrompt] = useState('');
  const [saved, setSaved] = useState<SavedDispatch>(loadSaved);
  const mode = saved.mode;
  const [panel, setPanel] = useState<RunnerPanel>(null);
  const [managedId, setManagedId] = useState<string | null>(null);
  const [managedTools, setManagedTools] = useState<ManagedTool[] | null>(null);
  const [managedToolsError, setManagedToolsError] = useState('');
  const [canAutoEdit, setCanAutoEdit] = useState(false);
  const [canUseImages, setCanUseImages] = useState(false);
  const [dispatchImages, setDispatchImages] = useState<ImageDraft>(emptyDraft);
  const [selectedTaskId, setSelectedTaskId] = useState(() => requestedTaskId ?? taskSelection.read());
  const [requestedTaskUnavailable, setRequestedTaskUnavailable] = useState(false);
  const [eventsByTask, setEventsByTask] = useState<Record<string, RunnerEvent[]>>({});
  const [removal, setRemoval] = useState<RunnerDevice | null>(null);
  const [removing, setRemoving] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [dispatching, setDispatching] = useState(false);
  const followupInput = useRef<HTMLTextAreaElement>(null);
  const [followups, setFollowups] = useState<Record<string, string>>({});
  const [followupImages, setFollowupImages] = useState<Record<string, ImageDraft>>({});
  const [earlierPrompts, setEarlierPrompts] = useState<Record<string, Record<number, string>>>({});
  const followup = selectedTaskId ? followups[selectedTaskId] ?? '' : '';
  const outbox = useRef(new Map<string, { sent: Promise<void>; controller: AbortController }>());
  const drafts = useRef({ followups, followupImages });
  drafts.current = { followups, followupImages };
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [unsent, setUnsent] = useState<Record<string, { text: string; draft: ImageDraft }[]>>({});
  const [followupErrors, setFollowupErrors] = useState<Record<string, string>>({});
  const [pollError, setPollError] = useState<string | null>(null);
  const taskRevision = useRef(0);
  const eventsRef = useRef(eventsByTask);
  const selectedTaskIdRef = useRef(selectedTaskId);
  const requestedTaskIdRef = useRef<string | null>(requestedTaskId);
  eventsRef.current = eventsByTask;
  selectedTaskIdRef.current = selectedTaskId;

  useEffect(() => {
    requestedTaskIdRef.current = requestedTaskId;
    setRequestedTaskUnavailable(false);
  }, [requestedTaskId]);

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);
  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  useEffect(() => {
    if (selectedTask) taskSelection.save(selectedTask.id);
  }, [selectedTask?.id]);

  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    setHistoryOpen(false);
    if (creating) dispatchInput.current?.focus({ preventScroll: true });
  }, [creating, creating ? null : selectedTaskId]);

  function startTask() {
    if (devices.some(device => device.repos.length)) openPanel('projects');
    else enterComposer();
  }

  function enterComposer() {
    openPanel(null);
    setHistoryOpen(false);
    onNavigate('/runner-home');
    if (creating) requestAnimationFrame(() => dispatchInput.current?.focus());
  }

  function showTask(id: string) {
    setSelectedTaskId(id);
    setRequestedTaskUnavailable(false);
    setHistoryOpen(false);
    openPanel(null);
    onNavigate('/runner-history');
  }

  const taskEvents = selectedTask ? eventsByTask[selectedTask.id] ?? [] : [];
  const selectedFollowupImages = selectedTask ? followupImages[selectedTask.id] ?? emptyDraft : emptyDraft;
  function updateFollowupImages(change: (draft: ImageDraft) => ImageDraft) {
    if (!selectedTask) return;
    const id = selectedTask.id;
    setFollowupImages((current) => ({ ...current, [id]: change(current[id] ?? emptyDraft) }));
  }
  const selectedRepo = selectedDevice?.repos.find((repo) => repo.id === selectedRepoId);
  const selectedDeviceActiveCount = activeTaskCount(tasks, selectedDeviceId);
  const selectedDeviceMaxConcurrency = maxConcurrency(selectedDevice);
  const selectedDeviceAtCapacity = selectedDeviceActiveCount >= selectedDeviceMaxConcurrency;
  const appliesToRepo = (tool: RunnerTool) => tool.enabled && (!tool.repoIds.length || tool.repoIds.includes(selectedRepoId));
  const chromeTool = selectedDevice?.toolsSynced && selectedDevice.tools?.find(tool => tool.id === 'chrome' && tool.kind === 'chrome' && appliesToRepo(tool));
  const editingMode = mode === 'edit' || mode === 'autoEdit';
  const remoteTools = editingMode && selectedDevice?.toolsSynced ? (selectedDevice.tools ?? []).filter(tool =>
    tool.kind === 'http' && appliesToRepo(tool)) : [];
  const taskToolIds = selectedTask?.toolIds ?? [];
  const taskRemoteIds = taskToolIds.filter(id => id !== 'chrome');
  const taskManagedToolIds = selectedTask?.managedToolIds ?? [];
  const availableTools = chromeTool ? [chromeTool, ...remoteTools] : remoteTools;
  const availableManaged = editingMode && selectedDevice?.managedSupported ? managedTools ?? [] : [];
  const toolIds = saved.toolIds.filter((id) => availableTools.some((tool) => tool.id === id));
  const managedToolIds = saved.managedToolIds.filter((id) => availableManaged.some((tool) => tool.id === id));
  const managedDeviceId = devices.find(device => device.id === managedId)?.id ?? selectedDeviceId;
  const selectedTaskDevice = selectedTask ? devices.find((device) => device.id === selectedTask.deviceId) : undefined;
  const selectedTaskRepo = selectedTaskDevice?.repos.find(repo => repo.id === selectedTask?.repoId);
  const selectedTaskDeviceActiveCount = selectedTask ? activeTaskCount(tasks, selectedTask.deviceId) : 0;
  const selectedTaskDeviceMaxConcurrency = maxConcurrency(selectedTaskDevice);
  const continuing = selectedTask && !terminalStatuses.has(selectedTask.status);
  const selectedTaskDeviceAtCapacity = Boolean(!continuing && selectedTaskDevice?.online && selectedTaskDeviceActiveCount >= selectedTaskDeviceMaxConcurrency);
  const canFollowUp = selectedTask && selectedTask.status !== 'stopping' && !selectedTaskDeviceAtCapacity &&
    (followup.trim() || selectedFollowupImages.files.length > 0) && (!selectedFollowupImages.files.length || canUseImages) &&
    (continuing || (taskEvents.at(-1)?.seq ?? 0) === selectedTask.lastSeq);
  const canDispatch = Boolean(selectedDevice?.online && selectedRepo && (mode !== 'autoEdit' || canAutoEdit) && (prompt.trim() || dispatchImages.files.length) && (!dispatchImages.files.length || canUseImages) && !dispatching && !selectedDeviceAtCapacity);

  function updateSaved(patch: Partial<SavedDispatch>) {
    const next = { ...saved, ...patch };
    try { localStorage.setItem(savedKey, JSON.stringify(next)); } catch { /* storage unavailable */ }
    setSaved(next);
  }
  function toggleTool(kind: 'toolIds' | 'managedToolIds', id: string) {
    const ids = saved[kind];
    updateSaved({ [kind]: ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id] });
  }
  // Prefer the repository remembered for this device; fall back to its first repository.
  const repoFor = (device?: RunnerDevice) => device?.repos.find((repo) => repo.id === saved.repos[device.id])?.id ?? device?.repos[0]?.id ?? '';

  function selectDevice(id: string) {
    if (id === selectedDeviceId) return;
    setSelectedRepoId(repoFor(devices.find((device) => device.id === id)));
    setSelectedDeviceId(id);
  }

  useEffect(() => {
    if (!creating || !editingMode || !selectedDevice?.managedSupported) return;
    const controller = new AbortController();
    setManagedTools(null);
    setManagedToolsError('');
    void listManagedTools(controller.signal).then(({ tools }) => {
      if (!controller.signal.aborted) setManagedTools(tools);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      if (reason instanceof UnauthorizedError) { onUnauthorized?.(); return; }
      setManagedToolsError(reason instanceof Error ? reason.message : 'Managed MCP 服务加载失败。');
    });
    return () => controller.abort();
  }, [editingMode, creating, selectedDevice?.managedSupported, selectedDeviceId]);

  function handleError(reason: unknown) {
    if (reason instanceof UnauthorizedError) { onUnauthorized?.(); return; }
    setError(reason instanceof Error ? reason.message : '本机编码服务不可用');
  }

  useEffect(() => {
    if (!selectedRepo) setSelectedRepoId(repoFor(selectedDevice));
  }, [selectedDevice, selectedRepo]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let previouslyActive = new Set<string>();
    const poll = async () => {
      const revision = taskRevision.current;
      try {
        const [deviceData, taskData] = await Promise.all([listRunnerDevices(signal), listRunnerTasks(signal)]);
        if (signal.aborted || revision !== taskRevision.current) return;
        setDevices(deviceData.devices);
        setCanUseImages(deviceData.imageInput === true);
        setCanAutoEdit(deviceData.autoEdit === true);
        setSelectedDeviceId((current) => deviceData.devices.some(device => device.id === current)
          ? current : (deviceData.devices.find(device => device.online) ?? deviceData.devices[0])?.id ?? '');
        const requested = requestedTaskIdRef.current;
        const requestedTask = taskData.tasks.find(task => task.id === requested);
        const selected = requestedTask?.id
          ?? taskData.tasks.find(task => task.id === selectedTaskIdRef.current)?.id
          ?? (requested ? undefined : taskData.tasks[0]?.id);
        // Collect simultaneous completions without downloading all historical logs on page load.
        const active = new Set(taskData.tasks.filter(task => activeStatuses.has(task.status)).map(task => task.id));
        const relevant = taskData.tasks.filter(task => task.id === selected || active.has(task.id) || previouslyActive.has(task.id));
        const responses = await Promise.allSettled(relevant.map(task => getRunnerTaskEvents(task.id, eventsRef.current[task.id]?.at(-1)?.seq ?? 0, signal)));
        // Commit each status with its events, never over a newer local action.
        if (signal.aborted || revision !== taskRevision.current) return;
        const results = responses.flatMap(response => response.status === 'fulfilled' ? [response.value] : []);
        const failure = responses.find(response => response.status === 'rejected');
        responses.forEach((response, index) => {
          if (response.status === 'rejected') active.add(relevant[index].id);
        });
        previouslyActive = active;
        const updates = new Map(results.map(({ task }) => [task.id, task]));
        if (requested && requestedTaskIdRef.current === requested) {
          setRequestedTaskUnavailable(!requestedTask);
          if (requestedTask) requestedTaskIdRef.current = null;
          setSelectedTaskId(requestedTask?.id ?? null);
        } else {
          setSelectedTaskId((current) => taskData.tasks.some(task => task.id === current) ? current : selected ?? null);
        }
        setTasks(taskData.tasks.map((task) => updates.get(task.id) ?? task));
        setEventsByTask((current) => {
          const next = { ...current };
          for (const { task, events } of results) {
            const prior = next[task.id] ?? [];
            const cursor = prior.at(-1)?.seq ?? 0;
            const fresh = events.filter((event) => event.seq > cursor);
            if (fresh.length) next[task.id] = [...prior, ...fresh];
          }
          return next;
        });
        if (failure) throw failure.reason;
        setPollError(null);
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof UnauthorizedError) onUnauthorized?.();
        else setPollError(reason instanceof Error ? reason.message : '无法刷新本机任务');
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          timer = window.setTimeout(poll, 1000);
        }
      }
    };
    void poll();
    return () => { window.clearTimeout(timer); controller.abort(); };
  // Poll state is deliberately read from refs to avoid recreating the loop after each event.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const { handoffs: next } = await listRunnerHandoffs(controller.signal);
        if (!controller.signal.aborted) { setHandoffs(next); setHandoffsError(''); }
      } catch (reason) {
        if (!controller.signal.aborted && !(reason instanceof UnauthorizedError)) setHandoffsError(reason instanceof Error ? reason.message : '无法刷新任务交接');
        if (!controller.signal.aborted && reason instanceof UnauthorizedError) onUnauthorized?.();
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000);
      }
    };
    void refresh();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [onUnauthorized]);

  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, new Date(pairing.expiresAt).getTime() - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);

  useEffect(() => { setPairing(null); }, [devices.length]);

  async function confirmRemoval() {
    if (!removal || removing) return;
    setRemoving(true);
    try {
      await removeRunnerDevice(removal.id);
      taskRevision.current += 1;
      setDevices(current => current.filter(device => device.id !== removal.id));
      if (selectedDeviceId === removal.id) {
        setSelectedRepoId('');
        setSelectedDeviceId('');
      }
      setError(null);
    } catch (reason) { handleError(reason); } finally {
      setRemoving(false);
      setRemoval(null);
    }
  }

  async function makePairing() {
    try { const next = await createPairing(); setPairing(next); setError(null); } catch (reason) { handleError(reason); }
  }

  async function dispatch() {
    if (!canDispatch) return;
    setDispatching(true);
    try {
      const text = prompt.trim() || imagePrompt;
      const { task } = await createRunnerTask({ deviceId: selectedDeviceId, repoId: selectedRepoId, prompt: text, mode,
        ...(toolIds.length ? { toolIds } : {}), ...(managedToolIds.length ? { managedToolIds } : {}), ...await attachments(dispatchImages) });
      taskRevision.current += 1;
      setTasks((current) => [task, ...current.filter((item) => item.id !== task.id)]);
      requestedTaskIdRef.current = null;
      showTask(task.id);
      setPrompt('');
      setDispatchImages(emptyDraft);
      setToolsOpen(false);
    } catch (reason) { handleError(reason); } finally { setDispatching(false); }
  }

  async function updateTask(action: () => Promise<{ task: RunnerTask }>) {
    try {
      const { task } = await action();
      taskRevision.current += 1;
      setTasks((current) => current.map((item) => item.id === task.id ? task : item));
      setError(null);
    } catch (reason) { handleError(reason); }
  }

  function updateFollowup(id: string, value: string) {
    setFollowups(current => ({ ...current, [id]: value }));
  }

  function submitFollowup() {
    if (!selectedTask || !canFollowUp) return;
    const id = selectedTask.id;
    const previous = outbox.current.get(id);
    const controller = previous && !previous.controller.signal.aborted ? previous.controller : new AbortController();
    const draft = selectedFollowupImages;
    updateFollowup(id, '');
    updateFollowupImages(() => emptyDraft);
    setSending(current => ({ ...current, [id]: true }));
    setFollowupErrors(current => ({ ...current, [id]: '' }));
    // Serialize uploads per task so a large screenshot cannot be overtaken by text.
    const sent = (previous?.sent ?? Promise.resolve()).then(async () => {
      if (controller.signal.aborted) return;
      const input = { message: followup.trim() || imagePrompt, ...await attachments(draft) };
      if (controller.signal.aborted) return;
      const { task } = continuing
        ? await sendRunnerMessage(id, { ...input, queued: true }, controller.signal)
        : await sendRunnerMessage(id, input);
      if (controller.signal.aborted) return;
      taskRevision.current += 1;
      setTasks(current => current.map(item => item.id === id && item.lastSeq <= task.lastSeq ? task : item));
      if (!continuing) {
        const afterSeq = taskEvents.slice(0, -1).reverse().find(event => event.type === 'result')?.seq ?? 0;
        setEarlierPrompts(current => ({ ...current, [id]: { ...current[id], [afterSeq]: selectedTask.prompt } }));
      }
      setError(null);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      if (reason instanceof UnauthorizedError) onUnauthorized?.();
      else setFollowupErrors(current => ({ ...current, [id]: reason instanceof Error ? reason.message : '追问发送失败，请重试。' }));
      if (drafts.current.followups[id] || drafts.current.followupImages[id]?.files.length || outbox.current.get(id)?.sent !== sent) {
        setUnsent(current => ({ ...current, [id]: [...current[id] ?? [], { text: followup, draft }] }));
      } else {
        updateFollowup(id, followup);
        updateFollowupImages(() => draft);
      }
    }).finally(() => {
      if (outbox.current.get(id)?.sent !== sent) return;
      outbox.current.delete(id);
      setSending(current => ({ ...current, [id]: false }));
    });
    outbox.current.set(id, { sent, controller });
  }

  const deviceLabel = selectedDevice?.name || '选择设备';
  const alert = (error || pollError) && <p className="service-status" role="alert">{error || pollError}</p>;
  const toolsButton = <button type="button" className="runner-plain" aria-label="工具管理" aria-haspopup="dialog" disabled={dispatching}
    onClick={() => setManagedId(selectedDeviceId)}><Wrench size={17} /><span>工具管理</span></button>;
  function openPanel(next: RunnerPanel) {
    setError(null);
    setPanel(next);
  }
  function followSection(event: React.MouseEvent<HTMLAnchorElement>, next: RunnerSection) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(next);
  }
  return <div className="runner-shell" id="runner-home">
    <header className="runner-header">
      <div className="runner-frame runner-top">
        <button type="button" onClick={onBack} aria-label="AI Workspace · 返回聊天"><span className="brand-mark">AI Workspace</span></button>
        <nav aria-label="本机编码导航">
          <a href="/runner-home" onClick={event => followSection(event, '/runner-home')} aria-current={section === '/runner-home' ? 'page' : undefined}><LayoutDashboard size={17} /> 本机编码</a>
          <a href="/runner-history" onClick={event => followSection(event, '/runner-history')} aria-current={section === '/runner-history' ? 'page' : undefined}><History size={17} /> 执行记录</a>
          <button type="button" className="runner-nav-button" onClick={() => openPanel('handoffs')}><GitBranch size={17} /> 任务交接{handoffs.filter(item => item.incoming && item.status === 'pending').length > 0 && <b className="runner-todo-count">{handoffs.filter(item => item.incoming && item.status === 'pending').length}</b>}</button>
        </nav>
        <div className="runner-actions">
          {toolsButton}
          <button type="button" className="runner-secondary runner-device" aria-haspopup="dialog" onClick={() => openPanel('devices')}
            aria-label={`设备列表，${deviceLabel}${selectedDevice ? selectedDevice.online ? ' 在线' : ' 离线' : ''}`}>
            <Laptop size={17} /><span title={deviceLabel}>{deviceLabel}</span>
            {selectedDevice && <span className={`runner-online ${selectedDevice.online ? '' : 'offline'}`} />}<ChevronDown size={14} />
          </button>
          <button type="button" className="runner-plain" aria-label="返回聊天" onClick={onBack}><ArrowLeft size={17} /><span>返回聊天</span></button>
        </div>
      </div>
    </header>
    <main className="runner-main">
      <h1 className="sr-only">本机编码</h1>
      {panel === 'projects' && <ProjectPicker devices={devices} deviceId={selectedDeviceId} repoId={selectedRepoId}
        onClose={() => openPanel(null)} onPick={(deviceId, repoId) => {
          setSelectedDeviceId(deviceId);
          setSelectedRepoId(repoId);
          if (repoFor(devices.find(device => device.id === deviceId)) !== repoId) {
            updateSaved({ repos: { ...saved.repos, [deviceId]: repoId } });
          }
          enterComposer();
        }} />}
      {managedId !== null && <RunnerDialog className="runner-tools-dialog" title="工具管理" onClose={() => setManagedId(null)}>
        <RunnerToolManager key={managedDeviceId} devices={devices} selectedDeviceId={managedDeviceId} tasks={tasks}
          onSelectDevice={setManagedId} onToolsChange={(deviceId, tools) => {
            taskRevision.current += 1;
            setDevices(current => current.map(device => device.id === deviceId ? { ...device, tools, toolsSynced: false } : device));
          }} />
      </RunnerDialog>}
      {panel === 'handoffs' && <RunnerDialog className="runner-handoffs-dialog" title="任务交接" onClose={() => openPanel(null)}>
        <h2>任务交接</h2>
        {handoffsError && <p className="service-status" role="alert">{handoffsError}</p>}
        <RunnerHandoffList handoffs={handoffs} devices={devices} onError={handleError} onChanged={(handoff) => {
          setHandoffs(current => [handoff, ...current.filter(item => item.id !== handoff.id)]);
          if (handoff.targetTaskId) { requestedTaskIdRef.current = handoff.targetTaskId; showTask(handoff.targetTaskId); }
          else setHandoffsError('');
        }} onOpenTask={(id) => { requestedTaskIdRef.current = id; showTask(id); }} />
      </RunnerDialog>}
      {handoffTask && <RunnerDialog className="runner-handoff-dialog" title="交接任务" onClose={() => setHandoffTask(null)}>
        <RunnerHandoffDialog task={handoffTask} onError={reason => { if (reason instanceof UnauthorizedError) onUnauthorized?.(); }} onDone={handoff => {
          setHandoffs(current => [handoff, ...current.filter(item => item.id !== handoff.id)]);
          setHandoffTask(null);
          openPanel('handoffs');
        }} />
      </RunnerDialog>}
      {panel === 'devices' && <RunnerDialog className="runner-devices-dialog" title="设备列表" onClose={() => openPanel(null)}>
        <h2>已连接设备</h2>
        {alert}
        {loading ? <p>正在加载…</p> : devices.length === 0 ? <p>暂无设备。先在自己的电脑完成配对。</p> :
          <ul className="device-list">{devices.map(device => <li key={device.id}>
            <button type="button" aria-pressed={device.id === selectedDeviceId} disabled={dispatching}
              onClick={() => { selectDevice(device.id); openPanel(null); }}>
              <Laptop size={20} /><span>{device.name}
                <small>{device.online ? '在线' : '离线'} · {device.repos.length} 个仓库{device.online && ` · ${activeTaskCount(tasks, device.id)}/${maxConcurrency(device)} 个任务运行中`}</small>
              </span>
              <span className={`runner-online ${device.online ? '' : 'offline'}`} />
            </button>
            <button type="button" className="runner-icon remove-device" aria-label={`删除设备 ${device.name}`} title="删除设备"
              disabled={dispatching || removing} onClick={() => setRemoval(device)}><Trash2 size={16} /></button>
          </li>)}</ul>}
        <div className="pairing-card">
          <p>在本机 Runner 使用该码完成一次性配对。</p>
          <button type="button" className="runner-secondary" onClick={makePairing}><Plus size={16} /> 生成配对码</button>
          {pairing && <PairingCode key={pairing.code} pairing={pairing} />}
        </div>
      </RunnerDialog>}
      {removal && <RunnerDialog className="remove-device-dialog" title="删除设备？" busy={removing} onClose={() => setRemoval(null)}>
        <h2>删除设备？</h2>
        <p>将断开「<strong>{removal.name}</strong>」与工作台的连接，原配对立即失效。再次连接需要重新配对。</p>
        <p>不会删除本机仓库、工作树或已有任务记录。</p>
        <footer>
          <button type="button" className="runner-secondary" disabled={removing} onClick={() => setRemoval(null)}>取消</button>
          <button type="button" className="confirm-remove" disabled={removing} onClick={confirmRemoval}>{removing ? '正在删除…' : '确认删除'}</button>
        </footer>
      </RunnerDialog>}
      <div className="runner-workspace">
        <HistorySidebar open={historyOpen}>
          <TaskHistory key={userId} userId={userId} open={historyOpen} setOpen={setHistoryOpen} startTask={startTask} dispatching={dispatching}
            tasks={tasks} devices={devices} loading={loading} currentId={creating ? null : selectedTaskId}
            onSelect={id => { requestedTaskIdRef.current = null; showTask(id); }} />
          {selectedDevice?.online && <span className="runner-load" title={selectedDevice.name}><Workflow size={15} /> 当前设备并发占用 <b>{selectedDeviceActiveCount} / {selectedDeviceMaxConcurrency}</b></span>}
        </HistorySidebar>
        <div className="runner-content" ref={content}>
          {!panel && alert}
          {requestedTaskUnavailable && !creating && <p className="service-status" role="status">聊天中指定的 Runner 任务不可用或已过期，未自动打开其他任务。</p>}
          {creating ? <section className="runner-create" aria-label="新建任务">
            <div className="runner-breadcrumb">
              {selectedRepo ? <ProjectLogo deviceId={selectedDeviceId} repo={selectedRepo} name={selectedRepo.name} /> : <FolderClosed size={16} />}<span>{selectedRepo?.name || '本机编码'}</span> / <strong>新建任务</strong>
              {selectedTask && <button type="button" className="runner-icon" title="返回上次任务" aria-label="关闭新建任务" disabled={dispatching}
                onClick={() => showTask(selectedTask.id)}><X size={16} /></button>}
            </div>
            <div className="runner-compose">
              <h2>{selectedRepo ? <>要在 <button type="button" className="runner-picker runner-repo" aria-label={`切换项目，${selectedRepo.name}`}
                disabled={dispatching} onClick={startTask}><span>{selectedRepo.name}</span><ChevronDown size={18} /></button> 中构建什么？</> : '想在本机完成什么任务？'}</h2>
              <div className="runner-editor"
                onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
                onDrop={event => {
                  if (!event.dataTransfer.files.length) return;
                  event.preventDefault();
                  const files = Array.from(event.dataTransfer.files);
                  if (!dispatching) setDispatchImages(current => addFiles(current, files));
                }}>
                <textarea ref={dispatchInput} aria-label="任务说明" value={prompt} disabled={dispatching} onChange={(event) => setPrompt(event.target.value)}
                  onPaste={(event) => pasteImages(event, (files) => setDispatchImages((current) => addFiles(current, files)))}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229 || mode === 'autoEdit') return;
                    event.preventDefault();
                    if (!event.repeat) void dispatch();
                  }}
                  placeholder="描述任务，或粘贴截图…" rows={2} />
                <ImagePicker draft={dispatchImages} update={setDispatchImages} disabled={dispatching} supported={canUseImages} />
                <RunnerQuickCommands key={JSON.stringify([selectedDeviceId, selectedRepo?.id])} scene="dispatch" onUnauthorized={onUnauthorized} disabled={dispatching}
                  project={selectedRepo && { deviceId: selectedDeviceId, repoId: selectedRepo.id, name: selectedRepo.name }}
                  onPick={text => replaceWithCommand(dispatchInput.current, text, setPrompt)} />
                <div className="runner-editor-actions">
                  <label className="runner-picker"><ShieldCheck size={15} />{modeNames[mode]}<ChevronDown size={13} />
                    <select aria-label="执行模式" value={mode} disabled={dispatching} onChange={event => updateSaved({ mode: event.target.value as RunnerMode })}>
                      {(['plan', 'edit', 'autoEdit'] as const).map(value => <option key={value} value={value}>
                        {modeNames[value]}{value === 'plan' && '（默认）'}
                      </option>)}
                    </select>
                  </label>
                  {mode !== 'autoEdit' && <button type="button" className="runner-primary runner-send" onClick={dispatch} disabled={!canDispatch}
                    aria-label={dispatching ? '正在派发…' : '派发到本机 Runner'} title="派发到本机 Runner (⌘ / Ctrl + Enter)"><ArrowUp size={19} /></button>}
                </div>
              </div>
              <div className="runner-settings">
                <label className="runner-picker runner-target"><Laptop size={15} /><span>{deviceLabel}</span><ChevronDown size={14} />
                  <select aria-label="我的设备" value={selectedDeviceId} disabled={!devices.length || dispatching} onChange={event => selectDevice(event.target.value)}>
                    {!selectedDevice && <option value="">选择设备</option>}
                    {devices.map(device => <option key={device.id} value={device.id}>{device.name} · {device.online ? '在线' : '离线'}</option>)}
                  </select>
                </label>
                <span title="任务由自己的 Runner 在已提交 HEAD 的独立 worktree 执行。"><GitBranch size={14} /> HEAD · 独立 Worktree</span>
                <button type="button" aria-expanded={toolsOpen} aria-controls="runner-task-tools" onClick={() => setToolsOpen(!toolsOpen)}>
                  <Wrench size={14} /> 任务工具{toolIds.length + managedToolIds.length > 0 && <b>{toolIds.length + managedToolIds.length}</b>}<ChevronDown size={14} />
                </button>
              </div>
              <div id="runner-task-tools" hidden={!toolsOpen}>
                <fieldset className="runner-remote-tools" disabled={dispatching}>
                  <legend>本次任务工具</legend>
                  {!selectedDevice?.online ? <p>设备上线后可选择工具。</p> : <>
                    {chromeTool ? toolOption(chromeTool, toolIds.includes(chromeTool.id), () => toggleTool('toolIds', chromeTool.id))
                      : <p>{selectedDevice.toolsSupported && !selectedDevice.toolsSynced ? '正在同步设备工具…' : '如需使用 Chrome，请在工具管理中为当前仓库启用。'}</p>}
                    {editingMode ? <>
                      {remoteTools.length > 0 && <div className="runner-tool-group">
                        <strong>设备远程 MCP</strong>
                        <div className="runner-tool-options">{remoteTools.map(tool => toolOption(tool, toolIds.includes(tool.id), () => toggleTool('toolIds', tool.id)))}</div>
                      </div>}
                      {selectedDevice.managedSupported ? <div className="runner-tool-group">
                        <strong>Managed MCP</strong>
                        {managedToolsError ? <p role="alert">{managedToolsError}</p>
                          : managedTools === null ? <p>正在加载已授权服务…</p>
                          : managedTools.length ? <div className="runner-tool-options">{managedTools.map(tool => toolOption(tool, managedToolIds.includes(tool.id), () => toggleTool('managedToolIds', tool.id)))}</div>
                          : <p>当前账号没有已授权的 Managed MCP 服务。</p>}
                      </div> : <p>如需使用 Managed MCP，请更新 Runner 并重新连接设备。</p>}
                    </> : <p>只读规划模式仅可选择 Chrome。切换到编辑模式后可选择设备远程 MCP 和 Managed MCP。</p>}
                  </>}
                  {toolsButton}
                </fieldset>
              </div>
              {!loading && !selectedDevice?.online && <div className="runner-offline">
                {selectedDevice ? '当前设备离线，请启动 Runner 或切换设备。' : '请先连接本机 Runner。'}
                <button type="button" onClick={() => openPanel('devices')}>{devices.length ? '设备列表' : '连接本机'}</button>
              </div>}
              {selectedDevice?.online && !selectedDevice.repos.length && <div className="runner-offline">
                当前设备暂无仓库，请在 Runner 中添加仓库。
                <button type="button" onClick={() => openPanel('devices')}>设备列表</button>
              </div>}
              {selectedDevice?.online && selectedDeviceAtCapacity && <p className="runner-capacity-note" role="status">该设备任务已满额（{selectedDeviceActiveCount}/{selectedDeviceMaxConcurrency}），不会排队，请等待任务结束后再派发。</p>}
              {mode === 'edit' && <div className="runner-warning" role="note">{editNotice}</div>}
              {mode === 'autoEdit' && <div className="runner-warning" role="note">
                {canAutoEdit ? <AutoEditNotice repoName={selectedRepo?.name} /> : '当前工作台后端尚未支持自动批准编辑，请更新并重启后端。'}
                <button type="button" className="runner-primary" onClick={dispatch} disabled={!canDispatch}>{dispatching ? '正在派发…' : autoEditAction}</button>
              </div>}
            </div>
          </section> : !tasks.length ? <div className="runner-empty">
            <SquareTerminal size={32} />
            <h3>{loading ? '正在加载…' : '还没有派发任务。'}</h3>
            {!loading && (selectedDevice?.online ? <button type="button" className="runner-secondary" onClick={startTask}>创建第一个任务</button>
              : <button type="button" className="runner-secondary" onClick={() => openPanel('devices')}><Laptop size={16} /> {devices.length ? '选择设备' : '连接本机'}</button>)}
          </div> :
          <article className="runner-card runner-detail" key={selectedTaskId}>
            {!selectedTask ? <p>选择任务后查看执行详情。</p> : <>
              <div className="runner-section-heading">
                <h3 title={selectedTask.prompt}>{selectedTask.prompt}</h3>
                <span className={`runner-status ${selectedTask.status}`}>{statusText(selectedTask.status)}</span>
                {activeStatuses.has(selectedTask.status) && <button type="button" className="runner-stop" onClick={() => {
                  outbox.current.get(selectedTask.id)?.controller.abort();
                  void updateTask(() => stopRunnerTask(selectedTask.id));
                }} disabled={selectedTask.status === 'stopping'}>
                  <Square size={14} /> {selectedTask.status === 'stopping' ? '等待 Runner 确认停止' : '停止任务'}
                </button>}
                {terminalStatuses.has(selectedTask.status) && <button type="button" className="runner-secondary runner-handoff-button" disabled={!selectedTask.worktree || !selectedTaskDevice?.online || !selectedTaskDevice.handoffSupported} onClick={() => setHandoffTask(selectedTask)}><GitBranch size={15} /> 交接任务</button>}
              </div>
              <div className="runner-meta">
                <span><ProjectLogo deviceId={selectedTask.deviceId} repo={selectedTaskRepo} name={selectedTaskRepo?.name ?? selectedTask.repoId} /> {selectedTask.repoId}</span>
                <span>任务详情 · {modeNames[selectedTask.mode]}</span>
              </div>
              {selectedTask.worktree && <details className="task-meta"><summary><GitBranch size={15} /> 工作目录 · Worktree <ChevronDown size={14} /></summary><code>{selectedTask.worktree}</code></details>}
              {terminalStatuses.has(selectedTask.status) && (!selectedTask.worktree ? <p className="runner-handoff-note">该任务没有可交接的 Worktree。</p> : !selectedTaskDevice?.online ? <p className="runner-handoff-note">原设备离线，请启动 Runner 后再交接。</p> : !selectedTaskDevice.handoffSupported ? <p className="runner-handoff-note">原设备的 Runner 版本不支持任务交接，请升级后重新连接。</p> : null)}
              {taskToolIds.includes('chrome') && <p className="runner-task-tools">Chrome：Chrome DevTools</p>}
              {taskRemoteIds.length ? <p className="runner-task-tools">设备远程 MCP：{taskRemoteIds.map(id => (selectedTaskDevice?.tools ?? []).find(tool => tool.id === id)?.name ?? id).join('、')}</p> : null}
              {taskManagedToolIds.length ? <p className="runner-task-tools">Managed MCP：{taskManagedToolIds.map(id => managedTools?.find(tool => tool.id === id)?.name ?? id).join('、')}</p> : null}
              {selectedTask.pendingApproval && <div className="approval-card" key={selectedTask.pendingApproval.requestId}>
                {selectedTask.pendingApproval.toolName === 'Bash' ? <>
                  <strong>Bash 终端命令需要手工确认</strong>
                  <p>命令将以 Runner 的本机权限执行，可访问工作树外的文件和网络，输出会发送给模型。请核对完整命令及其调用的脚本。</p>
                  <pre>{shellCommand(selectedTask.pendingApproval.input)}</pre>
                </> : <>
                  <strong>{isMcpToolName(selectedTask.pendingApproval.toolName) ? 'MCP 调用需要手工确认' : '需要逐次审批'}</strong>
                  <p><code>{isMcpToolName(selectedTask.pendingApproval.toolName) ? readableRunnerToolName(selectedTask.pendingApproval.toolName) : selectedTask.pendingApproval.toolName}</code>{isMcpToolName(selectedTask.pendingApproval.toolName) && ' · 将按下列参数操作，并可能向模型发送相关数据。'}</p>
                  <pre>{safeJson(selectedTask.pendingApproval.input)}</pre>
                </>}
                <div>
                  <button type="button" className="runner-primary" onClick={() => void updateTask(() => respondRunnerApproval(selectedTask.id, selectedTask.pendingApproval!.requestId, true))}><Check size={15} /> 仅允许这一次</button>
                  <button type="button" className="runner-deny" onClick={() => void updateTask(() => respondRunnerApproval(selectedTask.id, selectedTask.pendingApproval!.requestId, false))}><X size={15} /> 拒绝</button>
                </div>
              </div>}
              {!taskEvents.length && selectedTask.lastSeq > 0 ? <p role="status">正在加载执行记录…</p> : <RunnerTranscript
                events={taskEvents} status={selectedTask.status} prompt={selectedTask.prompt}
                model={selectedTask.model} usage={selectedTask.usage} error={selectedTask.error} earlierPrompts={earlierPrompts[selectedTask.id]} imageCount={selectedTask.imageCount}
              />}
              {!!selectedTask.pendingMessages?.length && <ol className="runner-queue" aria-label="等待处理的追问">
                {selectedTask.pendingMessages.map(item => <li key={item.id}>
                  <small>{item.claimed ? '接收中' : '排队中'}</small>
                  <span>{item.message}{item.imageCount > 0 && ` · 附图 ${item.imageCount} 张`}</span>
                  {!item.claimed && <button type="button" onClick={() => void updateTask(() => withdrawRunnerMessage(selectedTask.id, item.id))}>撤回</button>}
                </li>)}
              </ol>}
              {!!unsent[selectedTask.id]?.length && <ol className="runner-queue" aria-label="未发送的追问">
                {unsent[selectedTask.id].map((item, i) => <li key={i}>
                  <small>未发送</small><span>{item.text || imagePrompt}</span>
                  <button type="button" disabled={!!followup || !!selectedFollowupImages.files.length} onClick={() => {
                    updateFollowup(selectedTask.id, item.text);
                    updateFollowupImages(() => item.draft);
                    setUnsent(current => ({ ...current, [selectedTask.id]: current[selectedTask.id].filter(entry => entry !== item) }));
                  }}>恢复草稿</button>
                </li>)}
              </ol>}
              {selectedTask.status !== 'stopping' && <form className="runner-followup" onSubmit={(event) => { event.preventDefault(); submitFollowup(); }}>
                <label>继续此会话{selectedTask.mode === 'autoEdit' && ' · 仍将自动批准文件编辑、Bash 命令和所选 MCP 调用'}
                  {continuing && <span className="runner-followup-hint">发送不会打断当前回复。停止任务会清空待处理的追问。</span>}
                  <textarea ref={followupInput} aria-label="继续任务" value={followup} rows={1}
                    placeholder="继续追问，沿用当前工作目录…（Enter 发送，Option / Alt + Enter 换行）"
                    onChange={event => updateFollowup(selectedTask.id, event.target.value)}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.metaKey) return;
                      event.preventDefault();
                      const input = event.currentTarget;
                      if (event.altKey) {
                        input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
                        updateFollowup(selectedTask.id, input.value);
                      } else if (!event.repeat) {
                        input.form?.requestSubmit();
                      }
                    }}
                    onPaste={event => pasteImages(event, files => updateFollowupImages(current => addFiles(current, files)))} />
                  {followupErrors[selectedTask.id] && <span className="service-status" role="alert">{followupErrors[selectedTask.id]}</span>}
                </label>
                <RunnerQuickCommands key={selectedTaskRepo ? selectedTask.id : 'unregistered'} scene="followup" onUnauthorized={onUnauthorized}
                  project={selectedTaskRepo && { deviceId: selectedTask.deviceId, repoId: selectedTaskRepo.id, name: selectedTaskRepo.name }}
                  onPick={text => replaceWithCommand(followupInput.current, text, value => updateFollowup(selectedTask.id, value))} />
                <ImagePicker draft={selectedFollowupImages} update={updateFollowupImages} disabled={false} supported={canUseImages} />
                {selectedTaskDeviceAtCapacity && <p className="runner-capacity-note" role="status">该任务所属设备任务已满额（{selectedTaskDeviceActiveCount}/{selectedTaskDeviceMaxConcurrency}），不会排队，请等待任务结束后再追问。</p>}
                <button type="submit" className="runner-secondary" disabled={!canFollowUp}>
                  {sending[selectedTask.id] && !canFollowUp ? '发送中…' : continuing ? '发送' : '继续'}
                </button>
              </form>}
            </>}
          </article>}
          <footer><RunnerNotice /></footer>
        </div>
      </div>
    </main>
  </div>;
}

function formatDate(value: string | number) { const date = new Date(value); return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(); }
function shellCommand(input: unknown) {
  if (!input || typeof input !== 'object' || !('command' in input) || typeof input.command !== 'string') return safeJson(input);
  // Make invisible formatting and direction overrides visible during approval.
  return input.command.replace(/\p{Cf}|\r/gu, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

function safeJson(value: unknown) { try { return JSON.stringify(value, null, 2); } catch { return '[无法显示的数据]'; } }
function statusText(status: RunnerTask['status']) { return ({ queued: '排队中', running: '运行中', waiting_approval: '等待审批', stopping: '等待 Runner 确认停止', completed: '已完成', failed: '失败', cancelled: '已取消' } as const)[status]; }
