import { ArrowUp, Plus, Square } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { addFiles, pasteImages } from '../services/imageAttachments';
import type { ChatDraft } from '../types';
import ChatImages from './ChatImages';

const empty: ChatDraft = { text: '', files: [] };

interface ChatComposerProps {
  draftKey?: string;
  drafts?: Map<string, ChatDraft>;
  busy: boolean;
  disabled?: boolean;
  modelPicker?: ReactNode;
  toolPicker?: ReactNode;
  onSubmit: (message: string, files?: File[]) => void;
  onStop: () => void;
}

export default function ChatComposer({ draftKey = '', drafts, busy, disabled, modelPicker, toolPicker, onSubmit, onStop }: ChatComposerProps) {
  const [draft, setDraft] = useState(() => drafts?.get(draftKey) ?? empty);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const canSend = !disabled && !busy && Boolean(draft.text.trim() || draft.files.length);

  useLayoutEffect(() => {
    setDraft(drafts?.get(draftKey) ?? empty);
  }, [draftKey, drafts]);

  function update(next: ChatDraft) {
    setDraft(next);
    if (next.text || next.files.length) drafts?.set(draftKey, next);
    else drafts?.delete(draftKey);
  }

  function attach(files: File[]) {
    if (disabled || !files.length) return;
    update({ text: draft.text, ...addFiles(draft, files) });
    textarea.current?.focus();
  }

  function submit() {
    if (!canSend) return;
    const message = draft.text.trim();
    update(empty);
    if (draft.files.length) onSubmit(message, draft.files);
    else onSubmit(message);
    textarea.current?.focus();
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    submit();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  return (
    <form className="composer" onSubmit={handleSubmit} aria-label="消息输入">
      {draft.files.length > 0 && <ChatImages files={draft.files} onRemove={index => {
        update({ text: draft.text, files: draft.files.filter((_, i) => i !== index) });
        textarea.current?.focus();
      }} />}
      <textarea
        ref={textarea}
        aria-label="向工作台提问"
        placeholder={disabled ? '服务暂不可用' : draft.files.length ? '想了解图片中的什么？' : '发消息给 Workspace…'}
        value={draft.text}
        disabled={disabled}
        rows={1}
        onChange={(event) => update({ ...draft, text: event.target.value })}
        onPaste={event => pasteImages(event, attach)}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
      />
      {draft.error && <p className="chat-image-error" role="alert">{draft.error}</p>}
      <div className="composer-toolbar">
        <div className="composer-tools">
          <input hidden ref={picker} type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={disabled}
            onChange={event => {
              attach(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = '';
            }} />
          <button className="composer-attach" type="button" aria-label="添加图片" title="添加图片或直接粘贴截图，最多 4 张，合计 4 MiB"
            disabled={disabled} onClick={() => picker.current?.click()}><Plus size={21} /></button>
          {toolPicker}
        </div>
        <div className="composer-actions">
          {modelPicker}
          {busy ? (
            <button className="round-button stop-button" type="button" onClick={onStop} aria-label="停止生成" title="停止生成">
              <Square size={15} fill="currentColor" />
            </button>
          ) : (
            <button className="round-button" type="submit" disabled={!canSend} aria-label="发送消息" title="Enter 发送，Shift + Enter 换行">
              <ArrowUp size={19} strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
