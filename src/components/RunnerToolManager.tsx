import { useState } from 'react';
import { FlaskConical, Pencil, Plus, Save, Trash2 } from 'lucide-react';
import type { RunnerDevice, RunnerTask, RunnerTool } from '../services/runnerService';
import { createRunnerTool, deleteRunnerTool, testRunnerTool, updateRunnerTool } from '../services/runnerService';

function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !/[?#\\]/.test(value);
  } catch { return false; }
}

interface Props {
  devices: RunnerDevice[];
  selectedDeviceId: string;
  tasks: RunnerTask[];
  onSelectDevice: (id: string) => void;
  onToolsChange: (deviceId: string, tools: RunnerTool[]) => void;
}

export default function RunnerToolManager({ devices, selectedDeviceId, tasks, onSelectDevice, onToolsChange }: Props) {
  const device = devices.find(item => item.id === selectedDeviceId);
  const tools = device?.tools ?? [];
  const [draft, setDraft] = useState<RunnerTool | null>(null);
  const [notice, setNotice] = useState('');
  const [testNames, setTestNames] = useState<Record<string, string[]>>({});
  const [testing, setTesting] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = saving || Boolean(testing);
  const used = (id: string) => tasks.some(task => task.deviceId === device?.id && task.toolIds?.includes(id) && ['queued', 'running', 'waiting_approval', 'stopping'].includes(task.status));

  async function save(tool: RunnerTool) {
    if (!device || busy) return;
    const value = { ...tool, name: tool.name.trim() };
    if (!value.name || value.name.length > 40) return setNotice('工具名称需为 1–40 个字符。');
    if (value.kind === 'http' && (!value.id || value.enabled) && !validEndpoint(value.url ?? '')) {
      return setNotice('请输入不含凭据、查询参数或片段的公网 HTTPS MCP 地址。');
    }
    const previous = tools.find(item => item.id === value.id);
    if (previous && JSON.stringify(previous) === JSON.stringify(value)) {
      setDraft(null);
      return setNotice('配置没有变化。');
    }
    if (used(value.id) && !window.confirm('更改工具将停止正在使用它的任务，确定继续？')) return;
    setSaving(true);
    try {
      const { id, ...settings } = value;
      const response = id ? await updateRunnerTool(device.id, value) : await createRunnerTool(device.id, settings);
      onToolsChange(device.id, response.tools);
      setNotice(device.online ? '已保存。' : '已保存，设备上线后自动同步。');
      setDraft(null);
      setTestNames({});
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : '保存失败。'); }
    finally { setSaving(false); }
  }

  async function remove(tool: RunnerTool) {
    if (!device || busy || !window.confirm(`删除「${tool.name}」？${used(tool.id) ? '正在使用它的任务将停止。' : ''}此操作不可恢复。`)) return;
    setSaving(true);
    try {
      const response = await deleteRunnerTool(device.id, tool.id);
      onToolsChange(device.id, response.tools);
      setNotice('已删除。');
      setDraft(null);
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : '删除失败。'); }
    finally { setSaving(false); }
  }

  async function test(tool: RunnerTool) {
    if (!device || busy) return;
    setNotice('');
    setTesting(tool.id);
    setTestNames({});
    try {
      const response = await testRunnerTool(device.id, tool.id);
      setTestNames({ [tool.id]: response.names });
      setNotice('连接测试通过。');
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : '连接测试失败。'); }
    finally { setTesting(''); }
  }

  return <section className="runner-card tool-manager">
    <div className="runner-section-heading">
      <div><p className="runner-kicker">设备工具</p><h2>工具管理</h2></div>
      {device && <select aria-label="工具管理设备" value={device.id} onChange={event => onSelectDevice(event.target.value)} disabled={busy}>
        {devices.map(item => <option key={item.id} value={item.id}>{item.name} · {item.online ? '在线' : '离线'}</option>)}
      </select>}
    </div>
    {!device ? <p>请先配对设备。</p> : !device.toolsSupported ?
      <p className="runner-tool-warning">请升级工作台和 Runner 至 0.5.0 或更高版本，并重新连接设备。</p> : <>
      <p className="runner-tool-note">勾选 Chrome DevTools 后，桌面版 Runner 可访问本机、内网和公网的 HTTP/HTTPS 页面，支持读取快照、截图和查看控制台。编辑模式下还可点击和填表，可能修改数据。页面内容可能发送给模型。</p>
      {!device.toolsSynced && <p className="runner-tool-warning">{device.online ? '正在同步工具配置…' : '设备离线，可先保存配置，上线后自动同步。'}</p>}
      <div className="tool-list">{tools.map(tool => <article key={tool.id} className="tool-item">
          <div><strong>{tool.name}</strong><span className={tool.enabled ? 'tool-enabled' : 'tool-disabled'}>{tool.enabled ? '已启用' : '已停用'}</span>
            <small>{tool.kind === 'chrome' ? '内置浏览器 · 所有 HTTP/HTTPS 网站' : tool.url}</small>
            <small>适用仓库：{tool.repoIds.length ? tool.repoIds.map(id => device.repos.find(repo => repo.id === id)?.name ?? `${id}（已移除）`).join('、') : '全部'}</small>
          </div>
          <div className="tool-actions">
            <button type="button" disabled={busy || !!draft} onClick={() => void save({ ...tool, enabled: !tool.enabled })}>{tool.enabled ? '停用' : '启用'}</button>
            <button type="button" disabled={busy} onClick={() => { setDraft(tool); setNotice(''); }}><Pencil size={14} /> 编辑</button>
            <button type="button" disabled={busy || !!draft || !device.online || !device.toolsSynced} onClick={() => void test(tool)}><FlaskConical size={14} /> {testing === tool.id ? '测试中…' : '测试连接'}</button>
            {tool.kind === 'http' && <button type="button" disabled={busy || !!draft} className="runner-deny" onClick={() => void remove(tool)}><Trash2 size={14} /> 删除</button>}
          </div>
          {testNames[tool.id] && <p className="tool-test">可用工具：{testNames[tool.id].join('、')}</p>}
        </article>)}</div>
      {!draft && tools.filter(tool => tool.kind === 'http').length < 8 && <button type="button" className="runner-secondary tool-add" disabled={busy}
        onClick={() => { setDraft({ id: '', kind: 'http', name: '', enabled: false, url: 'https://', repoIds: [] }); setNotice(''); }}><Plus size={15} /> 添加远程 MCP</button>}
      {tools.some(tool => tool.kind === 'http') && <p className="runner-tool-note">请在新建任务中选择编辑模式并勾选所需服务。「自动批准编辑」会自动批准所选服务的调用，其他编辑任务需逐次确认。</p>}
      {draft && <form className="tool-editor" aria-label="编辑工具" onSubmit={event => { event.preventDefault(); void save(draft); }}>
        <h3>{draft.id ? `编辑 ${draft.name}` : '添加远程 MCP'}</h3>
        {draft.kind === 'http' && <>
          <label>名称<input aria-label="工具名称" maxLength={40} required value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
          <label>MCP 地址<input aria-label="MCP 地址" required type="url" value={draft.url ?? ''} onChange={event => setDraft({ ...draft, url: event.target.value })} />
            <small>仅支持免认证的公网 HTTPS Streamable HTTP，不要填写密钥。</small>
          </label>
        </>}
        <label className="tool-switch"><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} /> 启用此工具</label>
        <fieldset><legend>适用仓库（不选即全部）</legend>{[...device.repos, ...draft.repoIds.filter(id => !device.repos.some(repo => repo.id === id)).map(id => ({ id, name: `${id}（已移除，请取消勾选）` }))].map(repo => <label key={repo.id}><input type="checkbox" checked={draft.repoIds.includes(repo.id)}
          onChange={event => setDraft({ ...draft, repoIds: event.target.checked ? [...draft.repoIds, repo.id] : draft.repoIds.filter(id => id !== repo.id) })} /> {repo.name}</label>)}</fieldset>
        <footer><button type="button" className="runner-secondary" disabled={busy} onClick={() => { setDraft(null); setNotice(''); }}>取消</button>
          <button type="submit" className="runner-primary" disabled={busy}><Save size={14} /> {saving ? '保存中…' : '保存'}</button></footer>
      </form>}
      {notice && <p className="service-status" role="status">{notice}</p>}
    </>}
  </section>;
}
