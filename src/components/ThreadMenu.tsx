import { useLayoutEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { ThreadSummary } from '../types';

export interface ThreadMenuTarget {
  thread: ThreadSummary;
  trigger: HTMLElement;
  x: number;
  y: number;
}

interface ThreadMenuProps {
  target: ThreadMenuTarget;
  onClose: () => void;
  onDelete: (id: string) => Promise<void>;
}

export default function ThreadMenu({ target, onClose, onDelete }: ThreadMenuProps) {
  const { thread, trigger, x, y } = target;
  const menu = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (confirming) {
      const modal = dialog.current!;
      modal.showModal();
      return () => modal.close();
    }
    const panel = menu.current!;
    const { clientWidth, clientHeight } = document.documentElement;
    panel.style.left = `${Math.max(8, Math.min(x, clientWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(y, clientHeight - panel.offsetHeight - 8))}px`;
    panel.querySelector('button')?.focus({ preventScroll: true });
    function dismiss(event: Event) {
      if (!panel.contains(event.target as Node) && !trigger.contains(event.target as Node)) onClose();
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [confirming, trigger, x, y, onClose]);

  function cancel() {
    if (deleting) return;
    dialog.current?.close();
    trigger.focus({ preventScroll: true });
    onClose();
  }

  async function remove() {
    setDeleting(true);
    setError('');
    try {
      await onDelete(thread.threadId);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除会话失败，请稍后重试。');
      setDeleting(false);
    }
  }

  if (!confirming) return <div ref={menu} className="thread-menu" role="menu" aria-label="会话操作"
    onKeyDown={event => { if (event.key === 'Escape') cancel(); }}>
    <button type="button" role="menuitem" onClick={() => setConfirming(true)}><Trash2 size={15} /> 删除</button>
  </div>;

  return <dialog ref={dialog} className="thread-delete-dialog" aria-labelledby="thread-delete-title"
    onCancel={event => { event.preventDefault(); cancel(); }}>
    <h2 id="thread-delete-title">删除会话？</h2>
    <p>将从云端删除「<strong>{thread.title || '未命名对话'}</strong>」及全部消息，删除后无法恢复。</p>
    {error && <p className="history-error" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={deleting} onClick={cancel}>取消</button>
      <button type="button" disabled={deleting} onClick={remove}>{deleting ? '正在删除…' : '确认删除'}</button>
    </footer>
  </dialog>;
}
