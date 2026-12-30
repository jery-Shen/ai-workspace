import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Plus, X } from 'lucide-react';
import type { CustomModel, CustomModelDraft } from '../types';
import { validateCustomModel } from '../services/customModels';

interface Props {
  models: CustomModel[];
  onSave: (model: CustomModelDraft, editing: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}

const emptyModel = (): CustomModelDraft => ({ id: crypto.randomUUID(), name: '', model: '', baseUrl: '', apiKey: '', authType: 'bearer' });

export default function CustomModelsDialog({ models, onSave, onDelete, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<CustomModelDraft>(emptyModel);
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [originalBaseUrl, setOriginalBaseUrl] = useState<string | null>(null);
  const editing = models.some((model) => model.id === draft.id);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); previous?.focus(); };
  }, []);

  function select(model: CustomModel) {
    setDraft({ ...model, apiKey: '' });
    setOriginalBaseUrl(model.baseUrl);
    setShowKey(false);
    setError('');
    setDeleting(null);
  }

  function startNew() {
    setDraft(emptyModel());
    setOriginalBaseUrl(null);
    setShowKey(false);
    setError('');
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const requiresKey = !editing || draft.baseUrl.trim() !== originalBaseUrl;
    try {
      const value = validateCustomModel(draft, { requireApiKey: requiresKey });
      setPending(true);
      await onSave(value, editing);
      startNew();
    } catch (error) { setError(error instanceof Error ? error.message : '保存失败。'); }
    finally { setPending(false); }
  }

  async function remove(id: string) {
    try {
      setPending(true);
      await onDelete(id);
      if (draft.id === id) startNew();
      setDeleting(null);
      setError('');
    } catch (error) { setError(error instanceof Error ? error.message : '删除失败。'); }
    finally { setPending(false); }
  }

  const keyRequired = !editing || draft.baseUrl.trim() !== originalBaseUrl;
  return <dialog ref={dialog} className="custom-model-dialog" aria-labelledby="custom-model-title" onCancel={onClose}>
    <header className="model-dialog-header">
      <div><p className="eyebrow">由工作台安全保存</p><h2 id="custom-model-title">自定义模型</h2></div>
      <button type="button" className="model-icon-button" aria-label="关闭自定义模型配置" onClick={onClose} disabled={pending}><X size={18} /></button>
    </header>
    <p className="model-privacy">API Key 仅在新增或修改时安全提交给工作台服务器，之后不会返回到浏览器。编辑时留空将保留原密钥；修改 Base URL 时必须重新填写密钥。配置按当前账号共享，会话和 Runner 代码上下文也可能发送至所选目标服务，请仅使用可信模型。</p>
    {models.length > 0 && <ul className="custom-model-list" aria-label="已保存的自定义模型">
      {models.map((model) => <li key={model.id}>
        <button type="button" className="custom-model-entry" onClick={() => select(model)} disabled={pending}><strong>{model.name}</strong><span>{model.model}</span></button>
        {deleting === model.id ? <div className="model-delete-confirm"><span>确认删除？</span><button type="button" onClick={() => void remove(model.id)} disabled={pending}>确认删除 {model.name}</button><button type="button" onClick={() => setDeleting(null)} disabled={pending}>取消</button></div>
          : <button type="button" className="model-delete-button" aria-label={`删除 ${model.name}`} onClick={() => setDeleting(model.id)} disabled={pending}>删除</button>}
      </li>)}
    </ul>}
    <div className="model-editor-title"><h3>{editing ? '编辑模型' : '添加模型'}</h3>{editing && <button type="button" className="model-text-button" onClick={startNew} disabled={pending}><Plus size={14} /> 添加模型</button>}</div>
    <form onSubmit={(event) => void save(event)} className="custom-model-form">
      <div className="model-fields-row">
        <label>显示名称<input required maxLength={80} value={draft.name} disabled={pending} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="我的模型" /></label>
        <label>模型 ID<input required maxLength={200} value={draft.model} disabled={pending} onChange={(event) => setDraft({ ...draft, model: event.target.value })} placeholder="填写接口的模型 ID" autoCapitalize="none" spellCheck={false} /></label>
      </div>
      <label>Base URL<input required type="url" maxLength={2048} value={draft.baseUrl} disabled={pending} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} placeholder="https://api.example.com/v1" autoCapitalize="none" spellCheck={false} /></label>
      <p className="model-field-note">仅支持 Anthropic Messages 兼容接口。请填写根地址或以 /v1 结尾的地址，不要填写 /messages。</p>
      {/^http:/i.test(draft.baseUrl.trim()) && <p className="model-field-note" role="status">使用 HTTP 时，工作台服务端与模型之间的 API Key 和对话内容会明文传输，建议优先使用 HTTPS。</p>}
      <label>认证方式<select value={draft.authType} disabled={pending} onChange={(event) => setDraft({ ...draft, authType: event.target.value as CustomModel['authType'] })}><option value="bearer">Bearer Token</option><option value="x-api-key">x-api-key</option></select></label>
      <label>API Key<div className="model-key-input"><input required={keyRequired} type={showKey ? 'text' : 'password'} maxLength={4096} value={draft.apiKey} disabled={pending} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} placeholder={editing && !keyRequired ? '留空以保留原密钥' : undefined} autoComplete="off" autoCapitalize="none" spellCheck={false} /><button type="button" className="model-icon-button" aria-label={showKey ? '隐藏 API Key' : '显示 API Key'} disabled={pending} onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label>
      {keyRequired && editing && <p className="model-field-note">Base URL 已修改，请重新填写 API Key。</p>}
      {error && <p className="model-form-error" role="alert">{error}</p>}
      <footer className="model-dialog-footer"><span>新模型保存后会立即选中</span><button type="submit" className="model-primary-button" disabled={pending}>{pending ? '保存中…' : editing ? '保存修改' : '保存并使用'}</button></footer>
    </form>
  </dialog>;
}
