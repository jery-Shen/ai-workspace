import { useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronRight, CircleStop, LoaderCircle, Workflow } from 'lucide-react';
import type { ChatMessage } from '../types';
import './ChatProgress.css';

const states = {
  running: { icon: LoaderCircle, text: '执行中' },
  completed: { icon: Check, text: '已完成' },
  failed: { icon: AlertCircle, text: '失败' },
  interrupted: { icon: CircleStop, text: '已中断' },
};

function elapsedTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`;
}

export default function ChatProgress({ message }: { message: ChatMessage }) {
  const { steps = [], pending, createdAt, elapsedMs } = message;
  const phase = pending ? 'live' : 'history';
  const [expandedPhase, setExpandedPhase] = useState<string | null>(null);
  const expanded = expandedPhase === phase;
  const [now, setNow] = useState(Date.now);
  const panel = useRef<HTMLOListElement>(null);
  const panelId = useId();
  const active = steps.filter(step => step.status === 'running');
  const failed = steps.filter(step => step.status === 'failed').length;
  const elapsed = pending ? Math.max(0, now - createdAt) : elapsedMs;

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pending]);

  useEffect(() => {
    if (expanded && pending && panel.current) panel.current.scrollTop = panel.current.scrollHeight;
  }, [expanded, pending, steps.length]);

  if (!steps.length) return pending && !message.content ? (
    <div className="chat-progress progress-wait">
      <LoaderCircle size={15} className="spin" aria-hidden />正在处理
      <span className="progress-meta" aria-hidden>{elapsedTime(elapsed ?? 0)}</span>
    </div>
  ) : null;

  const interrupted = message.interrupted || message.error || steps.some(step => step.status === 'interrupted');
  let headline = interrupted ? '执行中断' : '执行过程';
  if (pending) {
    headline = message.streamingText ? '正在生成回答' : '正在整理结果';
    if (active.length) headline = `正在调用${active[0].label}`;
  }
  const SummaryIcon = pending ? LoaderCircle : interrupted ? CircleStop : Workflow;
  return (
    <div className="chat-progress">
      <button type="button" className="progress-trigger" aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpandedPhase(expanded ? null : phase)}>
        <SummaryIcon size={16} className={pending ? 'spin' : ''} aria-hidden />
        <span className="progress-title">{headline}</span>
        <span className="progress-meta">
          {steps.length} 次调用{active.length > 1 && ` · ${active.length} 项并行`}
          {failed > 0 && <span className="progress-failed"> · {failed} 次失败</span>}
          {elapsed !== undefined && <span aria-hidden> · {elapsedTime(elapsed)}</span>}
        </span>
        <ChevronRight className="progress-chevron" size={14} aria-hidden />
      </button>
      <ol ref={panel} id={panelId} className="progress-steps slim-scroll" aria-label="工具调用记录" hidden={!expanded}>
        {steps.map(({ step, label, status, durationMs }) => {
          const { icon: Icon, text } = states[status];
          return <li key={step} className={`progress-${status}`}>
            <Icon size={14} className={status === 'running' ? 'spin' : ''} aria-hidden />
            <span>{label}</span>
            <span className="progress-result">{text}</span>
            <span className="progress-time">{durationMs !== undefined && duration(durationMs)}</span>
          </li>;
        })}
      </ol>
    </div>
  );
}
