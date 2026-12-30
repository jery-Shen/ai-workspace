import { useState } from 'react';
import { Check, ExternalLink, RotateCw, X } from 'lucide-react';
import {
  acceptRunnerHandoff,
  cancelRunnerHandoff,
  rejectRunnerHandoff,
  retryRunnerHandoff,
  type Handoff,
  type RunnerDevice,
} from '../services/runnerService';

const labels = {
  publishing: '发布中', pending: '待接收', accepting: '接收中', accepted: '已接收',
  rejected: '已退回', cancelled: '已撤销', failed: '失败',
} as const;

interface AcceptDraft {
  deviceId: string;
  repoId: string;
  mode: 'edit' | 'plan';
  prompt: string;
  error?: string;
}

const initialPrompt = '请基于交接摘要和固定版本继续处理。';

function handoffTitle(handoff: Handoff) {
  return handoff.kind === 'self' ? '换设备续做' : handoff.kind === 'development' ? '交给开发' : '交给测试';
}

function initialDraft(handoff: Handoff, devices: RunnerDevice[]): AcceptDraft {
  const device = devices.find(item => item.online && item.handoffSupported &&
    (handoff.kind !== 'self' || item.id !== handoff.sourceDeviceId));
  return {
    deviceId: device?.id ?? '',
    repoId: device?.repos[0]?.id ?? '',
    mode: handoff.kind === 'testing' ? 'plan' : 'edit',
    prompt: initialPrompt,
  };
}

export default function RunnerHandoffList({ handoffs, devices, onChanged, onOpenTask, onError }: {
  handoffs: Handoff[];
  devices: RunnerDevice[];
  onChanged: (handoff: Handoff) => void;
  onOpenTask: (id: string) => void;
  onError: (error: unknown) => void;
}) {
  const [accepting, setAccepting] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, AcceptDraft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const awaiting = (item: Handoff) => item.incoming && (item.status === 'pending' || item.status === 'accepting');
  const incoming = handoffs.filter(awaiting);
  const outgoing = handoffs.filter(item => item.outgoing && !awaiting(item) && !(item.incoming && item.status === 'accepted'));
  const accepted = handoffs.filter(item => item.incoming && item.status === 'accepted');
  const closed = handoffs.filter(item => !item.outgoing && ['cancelled', 'rejected'].includes(item.status));

  function eligibleDevices(handoff: Handoff) {
    return devices.filter(device => device.online && device.handoffSupported &&
      (handoff.kind !== 'self' || device.id !== handoff.sourceDeviceId));
  }

  function openAccept(handoff: Handoff) {
    setAccepting(handoff.id);
    setDrafts(current => current[handoff.id] ? current : {
      ...current,
      [handoff.id]: initialDraft(handoff, devices),
    });
  }

  function updateDraft(id: string, patch: Partial<AcceptDraft>) {
    setDrafts(current => ({ ...current, [id]: { ...current[id], ...patch, error: undefined } }));
  }

  async function action(id: string, request: () => Promise<{ handoff: Handoff }>) {
    setBusy(id);
    try {
      onChanged((await request()).handoff);
      return true;
    } catch (error) {
      onError(error);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function accept(handoff: Handoff) {
    const draft = drafts[handoff.id];
    if (!draft?.deviceId || !draft.repoId || !draft.prompt.trim()) return;
    setBusy(handoff.id);
    try {
      const result = (await acceptRunnerHandoff(handoff.id, {
        deviceId: draft.deviceId,
        repoId: draft.repoId,
        mode: draft.mode,
        prompt: draft.prompt.trim(),
      })).handoff;
      onChanged(result);
      if (result.status !== 'accepting') setAccepting(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : '接收任务失败，请检查设备后重试。';
      setDrafts(current => ({ ...current, [handoff.id]: { ...draft, error: message } }));
      onError(error);
    } finally {
      setBusy(null);
    }
  }

  function group(title: string, items: Handoff[]) {
    return <section className="runner-handoff-group" aria-label={title}>
      <h3>{title}<span className="runner-count">{items.length}</span></h3>
      {items.length ? <ul>{items.map(handoff => {
        const draft = drafts[handoff.id];
        const eligible = eligibleDevices(handoff);
        const device = eligible.find(item => item.id === draft?.deviceId);
        const receiving = awaiting(handoff);
        return <li key={handoff.id} className="runner-handoff-item">
          <div>
            <strong>{handoffTitle(handoff)}</strong>
            <span className={`runner-status handoff-${handoff.status}`}>{labels[handoff.status]}</span>
            <small>发送人：{handoff.sender.name}</small>
            <small>接收人：{handoff.recipient.name}</small>
            <small>仓库：{handoff.repository} · 分支：{handoff.branch}</small>
            <small>固定 SHA：<code>{handoff.sha ?? '发布完成后确认'}</code></small>
            <p>{handoff.summary}</p>
            {handoff.error && <p className="runner-handoff-error">{handoff.error}</p>}
          </div>
          <div className="runner-handoff-actions">
            {handoff.targetTaskId && <button type="button" className="runner-secondary" onClick={() => onOpenTask(handoff.targetTaskId!)}>
              <ExternalLink size={14} /> 打开关联任务
            </button>}
            {handoff.outgoing && (handoff.status === 'publishing' || handoff.status === 'failed') && <button type="button" className="runner-secondary" disabled={busy === handoff.id} onClick={() => void action(handoff.id, () => retryRunnerHandoff(handoff.id))}>
              <RotateCw size={14} /> 重试发布
            </button>}
            {handoff.outgoing && handoff.status === 'pending' && <>
              <button type="button" className="runner-deny" disabled={busy === handoff.id} onClick={() => void action(handoff.id, () => cancelRunnerHandoff(handoff.id))}>
                <X size={14} /> 撤销
              </button>
              <small>撤销不会删除远端交接分支；有仓库权限的成员仍可能看到它。</small>
            </>}
            {receiving && <>
              <button type="button" className="runner-secondary" onClick={() => openAccept(handoff)}>
                {handoff.status === 'accepting' ? '继续接收' : '接收任务'}
              </button>
              {handoff.status === 'pending' && <button type="button" className="runner-deny" disabled={busy === handoff.id} onClick={() => void action(handoff.id, () => rejectRunnerHandoff(handoff.id))}>退回</button>}
            </>}
          </div>
          {accepting === handoff.id && draft && <div className="runner-handoff-accept">
            <p>接收后会在所选设备和仓库创建独立任务。不会沿用发送方的工具选择或自动批准。</p>
            {handoff.kind === 'self' && <p>已排除原发布设备，请选择另一台自己的在线 Runner。</p>}
            {!eligible.length && <p className="runner-handoff-error">没有可接收的在线设备。请升级并启动另一台支持交接的 Runner。</p>}
            <label>我的设备
              <select aria-label="接收设备" value={draft.deviceId} onChange={event => {
                const next = eligible.find(item => item.id === event.target.value);
                updateDraft(handoff.id, { deviceId: event.target.value, repoId: next?.repos[0]?.id ?? '' });
              }}>
                {!device && <option value="">选择设备</option>}
                {eligible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label>仓库
              <select aria-label="接收仓库" value={draft.repoId} onChange={event => updateDraft(handoff.id, { repoId: event.target.value })}>
                {!device?.repos.some(repo => repo.id === draft.repoId) && <option value="">选择仓库</option>}
                {device?.repos.map(repo => <option key={repo.id} value={repo.id}>{repo.name}</option>)}
              </select>
            </label>
            <fieldset className="runner-modes">
              <legend>执行模式</legend>
              <label><input type="radio" checked={draft.mode === 'edit'} onChange={() => updateDraft(handoff.id, { mode: 'edit' })} />逐次审批编辑</label>
              <label><input type="radio" checked={draft.mode === 'plan'} onChange={() => updateDraft(handoff.id, { mode: 'plan' })} />只读验证</label>
            </fieldset>
            <label>新任务首条指令
              <textarea aria-label="新任务首条指令" value={draft.prompt} maxLength={3000} onChange={event => updateDraft(handoff.id, { prompt: event.target.value })} />
            </label>
            {draft.error && <p className="runner-handoff-error" role="alert">{draft.error}</p>}
            <button type="button" className="runner-primary" disabled={!device?.repos.some(repo => repo.id === draft.repoId) || !draft.prompt.trim() || busy === handoff.id} onClick={() => void accept(handoff)}>
              <Check size={15} /> {busy === handoff.id ? '正在接收…' : handoff.status === 'accepting' ? '重试接收' : '确认接收'}
            </button>
          </div>}
        </li>;
      })}</ul> : <p>暂无任务。</p>}
    </section>;
  }

  return <div className="runner-handoff-list">
    {group('待我接收', incoming)}
    {group('我发出的', outgoing)}
    {group('已接收', accepted)}
    {!!closed.length && group('已退回或撤销', closed)}
  </div>;
}
