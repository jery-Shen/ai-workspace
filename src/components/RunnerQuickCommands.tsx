import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, Zap } from 'lucide-react';
import { UnauthorizedError } from '../services/authService';
import { listRunnerQuickCommands, type RunnerCommandProject, type RunnerCommandScene, type RunnerProjectCommand, type RunnerProjectCommandStatus, type RunnerQuickCommand } from '../services/runnerService';

export default function RunnerQuickCommands({ scene, project, onPick, onUnauthorized, disabled }: {
  scene: RunnerCommandScene;
  project?: RunnerCommandProject;
  onPick: (prompt: string) => void;
  onUnauthorized?: () => void;
  disabled?: boolean;
}) {
  const [commands, setCommands] = useState<RunnerQuickCommand[]>([]);
  const [projectCommands, setProjectCommands] = useState<RunnerProjectCommand[]>();
  const [projectStatus, setProjectStatus] = useState<RunnerProjectCommandStatus>();
  const { deviceId, repoId } = project ?? {};
  const [revision, reload] = useState(0);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const popup = panel.current;
    const bar = root.current;
    if (!open || !popup || !bar) return;
    const position = () => {
      const bounds = bar.getBoundingClientRect();
      const top = bar.closest('.runner-content')?.getBoundingClientRect().top ?? 0;
      const above = bounds.top - top - 16;
      const below = window.innerHeight - bounds.bottom - 16;
      const up = scene === 'followup' ? above >= 300 || above >= below : below < 300 && above > below;
      popup.dataset.side = up ? 'above' : 'below';
      popup.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    };
    position();
    popup.querySelector('input')?.focus({ preventScroll: true });
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [open, scene]);

  useEffect(() => {
    const controller = new AbortController();
    void listRunnerQuickCommands(scene, controller.signal, deviceId && repoId ? { deviceId, repoId } : undefined).then(data => {
      if (controller.signal.aborted) return;
      if (Array.isArray(data.commands)) setCommands(data.commands);
      setProjectCommands(Array.isArray(data.projectCommands) ? data.projectCommands : undefined);
      setProjectStatus(data.projectStatus);
    }).catch(reason => {
      // A failed shortcut request must not block manual input.
      if (controller.signal.aborted) return;
      if (reason instanceof UnauthorizedError) onUnauthorized?.();
      else { setProjectCommands(undefined); setProjectStatus('unavailable'); }
    });
    return () => controller.abort();
  }, [scene, deviceId, repoId, onUnauthorized, revision]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  if ((!commands.length && !project) || disabled) return null;
  const pinnedCount = scene === 'followup' ? 4 : 5;
  const Chevron = scene === 'dispatch' ? ChevronDown : ChevronUp;
  const custom = [...(projectCommands ?? [])].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const ordered: Array<RunnerQuickCommand & { pinned?: boolean }> = [...custom.filter(item => item.pinned), ...commands, ...custom.filter(item => !item.pinned)];
  // Keep both task templates immediately before More, even with pinned project commands.
  const templates = scene === 'dispatch' ? commands.filter(item => item.id === 'defect-fix' || item.id === 'task-development') : [];
  const pinned = [
    ...ordered.filter(item => item.pinned !== false && !templates.includes(item)).slice(0, pinnedCount - templates.length),
    ...templates,
  ];
  const keyword = query.trim().toLowerCase();
  const results = keyword
    ? ordered.filter(item => `${item.title} ${item.prompt}`.toLowerCase().includes(keyword))
    : ordered.filter(item => !pinned.includes(item));

  function pick(item: RunnerQuickCommand) {
    setOpen(false);
    onPick(item.prompt);
  }

  return <div className="runner-shortcuts" ref={root} role="group" aria-label="快捷指令"
    onKeyDown={event => {
      if (open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
    <Zap size={14} aria-hidden="true" />
    {pinned.map(item => <button type="button" key={item.id} title={item.prompt}
      onClick={() => pick(item)}>{item.title}</button>)}
    {(ordered.length > pinned.length || project) && <button type="button" ref={trigger} aria-label="更多快捷指令" aria-expanded={open}
      onClick={() => { setQuery(''); setOpen(!open); }}>更多 <Chevron size={13} /></button>}
    {open && <div ref={panel} className="runner-shortcut-panel" role="group" aria-label="选择快捷指令"
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button'));
        const index = options.indexOf(event.target as HTMLElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        options[(index + step + options.length) % options.length].focus();
      }}>
      <div className="runner-shortcut-search">
        <Search size={15} />
        <input type="search" aria-label="搜索快捷指令" placeholder="搜索指令名称或提示词" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat && results.length) pick(results[0]);
          }} />
      </div>
      <div className="runner-shortcut-list">
        {results.map(item => <button type="button" key={item.id} onClick={() => pick(item)}>
          <strong>{item.title}{item.pinned !== undefined && <small className="runner-shortcut-project">项目</small>}</strong><span>{item.prompt}</span>
        </button>)}
        {!results.length && <p role="status">{keyword ? '没有匹配的指令' : '没有其他指令'}</p>}
      </div>
      {project && <div className="runner-shortcut-source">
        <div><strong>{project.name}</strong> · <code>.runner/quick-commands.json</code></div>
        <div role="status">{projectStatus === 'invalid' ? '配置文件无效，请检查格式。'
          : projectStatus === 'offline' ? 'Runner 离线，暂时无法读取项目指令。'
          : projectStatus === 'unsupported' ? '请更新 Runner 以读取项目指令。'
          : projectStatus === 'unavailable' ? '暂时无法读取项目指令。'
          : projectStatus === 'ready' ? '在仓库中编辑后可重新读取。' : '正在读取项目指令…'}</div>
        <button type="button" className="runner-plain" onClick={() => reload(value => value + 1)}>重新读取</button>
      </div>}
    </div>}
  </div>;
}
