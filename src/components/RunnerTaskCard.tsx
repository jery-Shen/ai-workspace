import { AlertCircle, Check, CircleX, Clock3, ExternalLink, MonitorCog } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { RunnerCard, RunnerProposalCard } from '../types';
import { AutoEditNotice, autoEditAction, editNotice, runnerModeNames } from './RunnerAuthorization';

interface RunnerTaskCardProps {
  card: RunnerCard;
  proposalReadOnly?: boolean;
  onProposalAction?: (id: string, action: 'confirm' | 'cancel') => Promise<void>;
  onOpenTask?: (taskId: string) => void;
}

const statusNames = {
  queued: '排队中', running: '运行中', waiting_approval: '等待审批', stopping: '正在停止',
  completed: '已完成', failed: '失败', cancelled: '已取消',
} as const;

function proposalState(card: RunnerProposalCard) {
  if (card.state === 'pending' && card.expiresAt <= Date.now()) return '已过期';
  return ({ pending: '待确认', cancelled: '已取消', superseded: '已替换', dispatching: '派发结果待核实', created: '已派发', failed: '派发失败' } as const)[card.state];
}

export default function RunnerTaskCard({ card, proposalReadOnly = false, onProposalAction, onOpenTask }: RunnerTaskCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState('');
  const taskId = card.taskId;
  const deadline = card.kind === 'proposal' && card.state === 'pending' ? card.expiresAt : 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!deadline) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const canCancel = !proposalReadOnly && deadline > now;
  const canConfirm = !proposalReadOnly && (canCancel || (card.kind === 'proposal' && card.state === 'dispatching'));

  async function proposalAction(action: 'confirm' | 'cancel') {
    if (!onProposalAction || card.kind !== 'proposal' || submitting) return;
    setSubmitting(true);
    setActionError('');
    try { await onProposalAction(card.id, action); } catch (error) {
      setActionError(error instanceof Error ? error.message : '操作失败，请稍后重试。');
    } finally { setSubmitting(false); }
  }

  return <section className="runner-chat-card" aria-label={card.kind === 'proposal' ? `Runner 任务建议：${proposalState(card)}` : 'Runner 任务'}>
    <header>
      <span className="runner-chat-card-icon" aria-hidden="true"><MonitorCog size={17} /></span>
      <span><strong>{card.kind === 'proposal' ? '派发到本机 Runner' : 'Runner 任务'}</strong><small>{card.kind === 'proposal' ? proposalState(card) : statusNames[card.status]}</small></span>
    </header>
    {card.kind === 'proposal' ? <>
      <dl>
        <div><dt>设备</dt><dd>{card.deviceName}</dd></div>
        <div><dt>仓库</dt><dd>{card.repoName}</dd></div>
        <div><dt>模式</dt><dd>{runnerModeNames[card.mode]}</dd></div>
        <div><dt>模型</dt><dd>{card.model}</dd></div>
        <div><dt>工具</dt><dd>{card.tools.length ? card.tools.join('、') : '未选择'}</dd></div>
      </dl>
      <p className="runner-chat-prompt">{card.prompt}</p>
      {card.mode === 'edit' && <p className="runner-chat-warning" role="note">{editNotice}</p>}
      {card.mode === 'autoEdit' && <p className="runner-chat-warning" role="note"><AlertCircle size={15} /><AutoEditNotice repoName={card.repoName} /></p>}
      {card.taskId && <p className="runner-chat-task-id">任务 ID：<code>{card.taskId}</code>{card.status && ` · ${statusNames[card.status]}`}</p>}
      {(card.error || actionError) && <p className="runner-chat-error" role="alert">{actionError || card.error}</p>}
      {!proposalReadOnly && card.state === 'pending' && card.expiresAt > Date.now() && <p className="runner-chat-expiry"><Clock3 size={14} />请在 {new Date(card.expiresAt).toLocaleTimeString()} 前确认。</p>}
      <footer>
        {canConfirm && <button type="button" className="runner-chat-confirm" disabled={submitting} onClick={() => void proposalAction('confirm')}><Check size={15} />{submitting ? '正在提交…' : card.state === 'dispatching' ? '核实派发结果' : card.mode === 'autoEdit' ? autoEditAction : '确认派发'}</button>}
        {canCancel && <button type="button" className="runner-chat-cancel" disabled={submitting} onClick={() => void proposalAction('cancel')}><CircleX size={15} />取消</button>}
        {taskId && <button type="button" className="runner-chat-open" onClick={() => onOpenTask?.(taskId)}><ExternalLink size={15} />查看任务</button>}
      </footer>
    </> : <footer><button type="button" className="runner-chat-open" onClick={() => onOpenTask?.(card.taskId)}><ExternalLink size={15} />查看任务</button></footer>}
  </section>;
}
