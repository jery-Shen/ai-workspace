const byId = (id) => document.getElementById(id)
const repos = byId('repos')
const fields = byId('fields')
const code = byId('code')
const start = byId('start')
const stop = byId('stop')
const save = byId('save')
const pairing = byId('pairing')
const rebind = byId('rebind')
const add = byId('add')
let running = false
let busy = false
let paired = false
let showPairing = false

function message(text, error = false) {
  byId('message').textContent = text
  byId('message').classList.toggle('error', error)
}

function controls() {
  fields.disabled = busy
  fields.classList.toggle('running', running)
  for (const field of fields.elements) field.disabled = running
  start.hidden = save.hidden = running
  stop.hidden = !running
  stop.disabled = save.disabled = start.disabled = busy
  pairing.hidden = paired && !showPairing
  rebind.hidden = running || !paired || showPairing
  start.textContent = code.value ? '配对并启动' : '保存并启动'
  byId('empty').hidden = repos.childElementCount > 0
  byId('count').textContent = repos.childElementCount
  add.disabled = repos.childElementCount >= 50 || (running && byId('status').dataset.state !== 'connected')
}

async function request(operation, success) {
  if (busy) return
  busy = true
  controls()
  try {
    const { value, error } = await operation()
    if (error) return message(error, true)
    success(value)
  } catch { message('无法完成本机操作，请重新打开设置。', true) }
  finally { busy = false; controls() }
}

async function showIcon(row, directory) {
  const icon = row.querySelector('.repo-icon')
  const name = row.querySelector('.name').value.trim()
  const parts = name.split(/[\s._-]+/u).filter(Boolean)
  const initials = parts.length > 1 ? [parts[0], parts.at(-1)] : parts
  icon.textContent = initials.map(part => [...part][0]).join('').toUpperCase() || '#'
  icon.dataset.color = ((name.codePointAt(0) || 0) + name.length) % 5
  try {
    const src = await window.runner.projectIcon(directory)
    if (!src) return
    const image = new Image()
    image.alt = ''
    image.src = src
    await image.decode()
    if (row.querySelector('.path').value === directory) icon.replaceChildren(image)
  } catch { /* Keep the initials when an icon is missing or unreadable. */ }
}

function addRepo(repo) {
  const row = byId('repo').content.firstElementChild.cloneNode(true)
  row.querySelector('.id').value = repo.id
  row.querySelector('.name').value = repo.name
  row.querySelector('.path').value = repo.path
  void showIcon(row, repo.path)
  row.querySelector('.path').onchange = event => showIcon(row, event.target.value)
  row.querySelector('.name').onchange = () => showIcon(row, row.querySelector('.path').value)
  row.querySelector('.remove').onclick = () => { row.remove(); controls() }
  row.querySelector('.browse').onclick = () => request(window.runner.folder, (folder) => {
    if (!folder) return
    row.querySelector('.path').value = folder.path
    void showIcon(row, folder.path)
  })
  repos.append(row)
}

function render(config) {
  byId('hub').value = config.hubUrl || ''
  byId('name').value = config.name
  byId('data').value = config.dataDir
  byId('maxConcurrency').value = config.maxConcurrency ?? 3
  repos.replaceChildren()
  config.repos.forEach(addRepo)
}

add.onclick = () => {
  const live = running
  request(live ? window.runner.addRepository : window.runner.folder, result => {
    if (!result) return
    if (live) {
      addRepo(result.repo)
      message(result.warning || `已添加「${result.repo.name}」并同步到工作台。`, Boolean(result.warning))
    } else {
      const id = result.name.replace(/[^\p{L}\p{N}._-]+/gu, '-')
      addRepo({ id, name: result.name, path: result.path })
    }
    repos.lastElementChild.scrollIntoView({ block: 'nearest' })
  })
}
byId('chooseData').onclick = () => request(window.runner.folder, (folder) => {
  if (folder) byId('data').value = `${folder.path.replace(/[\\/]$/, '')}/.data`
})
fields.onpointerover = ({ target }) => {
  if (target instanceof HTMLInputElement && target !== code) {
    target.title = target.scrollWidth > target.clientWidth ? target.value : ''
  }
}
code.oninput = controls
rebind.onclick = () => { showPairing = true; code.value = ''; controls(); code.focus() }

function submit(launch) {
  if (!byId('data').value) byId('data').closest('details').open = true
  if (!byId('settings').reportValidity()) return
  const config = {
    hubUrl: byId('hub').value.trim(), name: byId('name').value, dataDir: byId('data').value,
    maxConcurrency: Number(byId('maxConcurrency').value),
    repos: Array.from(repos.children, (row) => ({
      id: row.querySelector('.id').value, name: row.querySelector('.name').value, path: row.querySelector('.path').value,
    })),
  }
  message(launch ? '正在检查配置并连接工作台…' : '正在检查配置…')
  request(() => window.runner.save(config, launch, code.value, showPairing && paired), (saved) => {
    render(saved.config)
    paired = Boolean(saved.paired)
    if (launch && paired) { code.value = ''; showPairing = false }
    else message(paired ? '配置已保存，可直接启动。' : '配置已保存，请输入配对码后启动。')
  })
}
byId('settings').noValidate = true
byId('settings').onsubmit = (event) => { event.preventDefault(); submit(true) }
save.onclick = () => submit(false)
stop.onclick = () => {
  if (!confirm('停止 Runner 会中断所有正在执行的任务，确定停止吗？')) return
  request(window.runner.stop, () => {})
}
const statuses = {
  connecting: ['连接中', '正在连接工作台，失败后会自动重试。'],
  connected: ['已连接', `关闭窗口后仍可接收任务。点击${window.runner.trayLocation}图标可重新打开。`],
  reconnecting: ['重新连接中', '连接已断开，正在自动重试…'],
  invalid: ['配对失效', '工作台拒绝了设备凭据，请使用新的配对码。'],
  unsupported: ['需要升级', '请升级工作台后端以支持仓库同步，再重新启动 Runner。'],
  failed: ['启动异常', '运行异常，请检查任务状态文件和目录权限。'],
  stopped: ['已停止', 'Runner 已停止，可以修改设置。'],
}
function showStatus(state) {
  const [label, text] = statuses[state]
  if (state === 'invalid') paired = false
  running = ['connecting', 'connected', 'reconnecting'].includes(state)
  byId('status').textContent = label
  byId('status').dataset.state = state
  message(text, ['failed', 'invalid', 'unsupported'].includes(state))
  controls()
}
const tabs = byId('tabs')
const address = byId('address')
const preview = window.runner.preview
let current
byId('openPreview').onclick = () => preview('open')
byId('backToSettings').onclick = () => preview('settings')
byId('newTab').onclick = () => preview('new')
for (const action of ['back', 'forward', 'reload']) byId(action).onclick = () => preview(action, current.id)
address.onfocus = () => address.select()
address.oninput = () => address.setCustomValidity('')
address.onkeydown = event => {
  if (event.key === 'Escape') {
    address.value = current.url
    address.blur()
  }
  if (event.key !== 'Enter' || event.isComposing) return
  const input = address.value.trim()
  const local = /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(input)
  const url = URL.parse(/^https?:\/\//i.test(input) ? input : `${local ? 'http' : 'https'}://${input}`)
  if (!url || url.username || url.password || (!/^https?:\/\//i.test(input) && input.includes('://'))) {
    address.setCustomValidity('请输入有效的 HTTP 或 HTTPS 网页地址')
    return address.reportValidity()
  }
  address.blur()
  preview('navigate', current.id, url.href)
}
tabs.onwheel = event => { if (!event.deltaX) tabs.scrollLeft += event.deltaY }
window.runner.onPreviews(({ active, previews, count }) => {
  const changed = active !== current?.id
  current = previews.find(page => page.id === active)
  byId('previewCount').hidden = !count
  byId('previewCount').textContent = count
  byId('settingsHeader').hidden = byId('settings').hidden = Boolean(current)
  byId('preview').hidden = !current
  document.title = current ? '网页预览' : 'Runner 设置'
  if (!current) return
  for (const tab of [...tabs.children]) {
    if (!previews.some(page => tab.id === `tab-${page.id}`)) tab.remove()
  }
  for (const [index, page] of previews.entries()) {
    let tab = byId(`tab-${page.id}`)
    if (!tab) {
      tab = byId('tabTemplate').content.firstElementChild.cloneNode(true)
      tab.id = `tab-${page.id}`
      tab.classList.toggle('task', page.task)
      tab.firstElementChild.onclick = () => preview('select', page.id)
      tab.lastElementChild.onclick = () => preview('close', page.id)
      tabs.insertBefore(tab, tabs.children[index] ?? null)
    }
    tab.classList.toggle('active', page.id === active)
    tab.firstElementChild.setAttribute('aria-selected', String(page.id === active))
    tab.firstElementChild.title = [page.title, page.url].filter(Boolean).join('\n')
    tab.querySelector('span').textContent = page.title
    tab.lastElementChild.title = page.task ? '关闭任务页面并清除登录状态' : '关闭标签页'
    tab.lastElementChild.setAttribute('aria-label', `关闭 ${page.title}`)
  }
  if (changed) byId(`tab-${active}`).scrollIntoView({ inline: 'nearest' })
  byId('back').disabled = !current.back
  byId('forward').disabled = !current.forward
  byId('reload').disabled = !current.url
  byId('blankTab').hidden = Boolean(current.url) || current.task
  if (changed || document.activeElement !== address) {
    address.setCustomValidity('')
    address.value = current.url
  }
  if (changed && !current.url && !current.task) address.focus()
})
window.runner.onStatus(showStatus)
request(window.runner.read, ({ config, file, state, startupError, paired: storedPaired }) => {
  render(config)
  paired = Boolean(storedPaired)
  if (state) showStatus(state)
  if (startupError) message(startupError, true)
  byId('file').textContent = `配置文件：${file}`
  controls()
})
