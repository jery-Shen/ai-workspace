import express from 'express'
import { randomUUID } from 'node:crypto'
import { createChatSessionStore } from '../services/chat-session-store.js'
import { GatewayConfigError, McpConfigError } from '../services/service-errors.js'
import { CustomModelConfigError } from '../services/custom-model-validation.js'
import { resolveUserModel } from '../services/model-resolver.js'
import { createModelRouter } from './models.js'
import { AUTO_TOOL_SCENARIO, NO_TOOLS_SCENARIO, RUNNER_SCENARIO, runnerScenario, ToolScenarioError, selectToolScenario, validateToolScenario } from '../services/tool-scenarios.js'
import { createRunnerTaskService } from '../services/runner-task-service.js'
import { createRunnerChatTools, useRunnerTools } from '../services/runner-chat-tools.js'
import { updateRunnerProposal } from '../services/runner-proposals.js'
import { RunnerHubError } from '../services/runner-hub.js'
import { ImageInputError, readImages } from '../services/image-input.js'

function startEventStream(res) {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders()
  return (event) => {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
  }
}

// One producer owns the model call. Each HTTP connection is only a subscriber.
function createRun(id) {
  const controller = new AbortController()
  const listeners = new Map()
  const steps = []
  const heartbeat = setInterval(() => {
    for (const res of listeners.keys()) res.write(': heartbeat\n\n')
  }, 15_000)
  return {
    id, controller, steps,
    subscribe(req, res, replay = false) {
      if (res.destroyed || res.writableEnded) return
      res.set('X-Chat-Run-Id', id)
      const send = startEventStream(res)
      const tools = req.get('X-Tool-Progress') === '1'
      listeners.set(res, event => {
        if (event.type !== 'tool' || tools) send(event)
      })
      res.once('close', () => listeners.delete(res))
      // Register and replay synchronously so no delta can slip through the gap.
      if (replay) {
        send({ type: 'delta', content: this.assistant?.content || '' })
        if (tools) for (const step of steps) send({ type: 'tool', ...step })
      }
    },
    send(event) {
      for (const notify of listeners.values()) notify(event)
    },
    close() {
      clearInterval(heartbeat)
      for (const res of listeners.keys()) res.end()
      listeners.clear()
    },
  }
}

export function streamTest(req, res) {
  const send = startEventStream(res)
  if (req.method === 'HEAD') return res.end()
  let seq = 0
  const tick = () => {
    send({ type: 'delta', seq: ++seq, content: new Date().toISOString() })
    if (seq === 10) {
      clearInterval(timer)
      send({ type: 'done' })
      res.end()
    }
  }
  const timer = setInterval(tick, 1000)
  res.once('close', () => clearInterval(timer))
  tick()
}

export function upstreamFailureMessage(error, hasImages = false) {
  const status = error.upstreamStatus
  let message = '模型请求失败，请检查网关连接和协议兼容性。'
  if (status === 401 || status === 403 || error.upstreamCode === 'authentication_failed') message = '模型网关拒绝认证或访问，请检查用户 Key 和模型权限。'
  else if (status === 404 || error.upstreamCode === 'model_not_found') message = '模型或网关请求路径不存在，请检查模型 ID 和网关地址。'
  else if (hasImages && (status === 400 || status === 422 || error.upstreamCode === 'invalid_request')) message = '模型网关拒绝了带图请求，请确认当前模型和网关支持图片输入。'
  else if (status === 400 || status === 422 || error.upstreamCode === 'invalid_request') message = '模型网关不接受当前请求参数，请检查 Anthropic Messages 协议兼容性。'
  else if (status === 429 || error.upstreamCode === 'rate_limit') message = '模型网关限流，请稍后重试。'
  else if (status >= 500 && status <= 599) message = '模型网关返回服务错误，重试仍未成功。'
  else if (error.upstreamCode === 'billing_error') message = '模型网关额度不足，请检查账户额度。'
  const detail = Number.isInteger(status) && status >= 400 && status <= 599 ? `（HTTP ${status}）` : ''
  return `${message}${detail} 上下文已重置。`
}

export function createChatRouter({ agent, gatewayService, preferences, mcpService, customModelLookup, timeoutMs = 180_000, threadTtlMs, sessionStore, hub } = {}) {
  const router = express.Router()
  const tasks = hub && createRunnerTaskService({ hub, gatewayService, preferences, mcpService, defaultModel: agent?.model })
  const store = sessionStore || createChatSessionStore({ ttlMs: threadTtlMs })
  const storageError = (_error, res) => res.status(503).json({ error: '会话存储暂不可用，请稍后重试。' })
  const pending = new Set()
  const route = (handler) => (req, res) => {
    const work = Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent && !res.destroyed) storageError(error, res)
      else if (!res.destroyed && !res.writableEnded) res.end()
    }).finally(() => pending.delete(work))
    pending.add(work)
    return work
  }
  const active = new Map()
  let closing = false
  // Only authenticated message submissions need room for 4 MiB of base64-encoded images.
  const streamPath = '/threads/:threadId/messages/stream'
  router.post(streamPath, express.json({ limit: '6mb', inflate: false }))
  router.use(express.json({ limit: '64kb' }))
  router.use(createModelRouter({ preferences, gatewayService, defaultModel: agent?.model, lookup: customModelLookup }))
  router.get('/tools', (_req, res) => {
    res.set('Cache-Control', 'no-store')
    res.json({ scenarios: tasks ? [runnerScenario] : [] })
  })
  router.use('/threads', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  router.get('/threads', route(async (req, res) => res.json({ threads: await store.list(req.user?.id) })))
  router.get('/threads/:threadId', route(async (req, res) => {
    const { threadId } = req.params
    // Read the lock first so an unlocked response always includes the final save.
    const busy = await store.isActive(threadId)
    const thread = await store.get(threadId, req.user?.id)
    if (!thread) return res.status(404).json({ error: '会话不存在或已过期。' })
    res.json({ ...store.summary(thread), messages: thread.messages, active: busy,
      ...(busy && thread.activeRunId && { activeRunId: thread.activeRunId }) })
  }))
  const runPath = '/threads/:threadId/runs/:runId'
  router.get(runPath + '/stream', route(async (req, res) => {
    const { threadId, runId } = req.params
    const thread = await store.get(threadId, req.user?.id)
    if (!thread || thread.channel === 'external') return res.status(404).json({ error: '会话不存在或已过期。' })
    const run = active.get(threadId)
    // Already finished, or owned by another worker. The client can read the checkpoint.
    if (!run || run.id !== runId) return res.status(204).end()
    run.subscribe(req, res, true)
  }))
  router.post(runPath + '/stop', route(async (req, res) => {
    const { threadId, runId } = req.params
    const thread = await store.get(threadId, req.user?.id)
    if (!thread || thread.channel === 'external') return res.status(404).json({ error: '会话不存在或已过期。' })
    const run = active.get(threadId)
    if (run?.id === runId) run.controller.abort()
    else if (thread.activeRunId === runId) await store.requestStop(threadId, runId)
    res.status(204).end()
  }))
  router.post('/threads', route(async (req, res) => res.status(201).json({ threadId: await store.create(req.user?.id) })))
  router.delete('/threads/:threadId', route(async (req, res) => {
    const { threadId } = req.params
    if (!await store.get(threadId, req.user?.id)) return res.status(404).json({ error: '会话不存在。' })
    if (!await store.begin(threadId)) return res.status(409).json({ error: '回答生成中，请先停止生成。' })
    try { await store.delete(threadId, req.user?.id); agent.clearThread(threadId) }
    finally { await store.end(threadId) }
    res.status(204).end()
  }))
  if (tasks) router.post('/threads/:threadId/runner-proposals/:id/:action(confirm|cancel)', route(async (req, res) => {
    const { threadId, id, action } = req.params
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).length) return res.status(400).json({ error: '卡片操作不接受任务参数。' })
    if (!await store.get(threadId, req.user.id)) return res.status(404).json({ error: '会话不存在或已过期。' })
    if (!await store.begin(threadId)) return res.status(409).json({ error: '会话正在处理中，请稍后重试。', code: 'THREAD_BUSY' })
    try {
      const runnerCard = await updateRunnerProposal({ store, tasks, hub, user: req.user, threadId, id, action })
      res.json({ runnerCard })
    } catch (error) {
      if (!(error instanceof RunnerHubError)) throw error
      res.status(error.status).json({ error: error.message })
    } finally { await store.end(threadId) }
  }))
  router.post(streamPath, route(async (req, res) => {
    const { threadId } = req.params
    let images
    try { images = readImages(req.body?.images) }
    catch (error) {
      if (!(error instanceof ImageInputError)) throw error
      return res.status(error.status).json({ error: error.message, contextPreserved: true })
    }
    const message = req.body?.message ?? ''
    if (typeof message !== 'string' || (!message.trim() && !images.length) || message.trim().length > 8000) {
      return res.status(400).json({ error: '问题不能为空，且不能超过 8,000 个字符。' })
    }
    let toolScenario
    try { toolScenario = validateToolScenario(req.body?.toolScenario) }
    catch { return res.status(400).json({ error: '工具模式无效。', code: 'TOOL_SCENARIO_INVALID' }) }
    let thread = await store.get(threadId, req.user?.id)
    if (!thread) return res.status(404).json({ error: '会话不存在或已过期，请新建会话。' })
    // Channel-owned threads (external channels) are visible here but can only be continued from that channel.
    if (thread.channel === 'external') return res.status(403).json({ error: '该会话为只读，请返回原渠道继续提问。', code: 'THREAD_READ_ONLY' })
    if (!await store.begin(threadId, timeoutMs + 60_000)) return res.status(409).json({ error: '当前会话正在生成回答。', code: 'THREAD_BUSY' })
    try {
      thread = await store.get(threadId, req.user?.id)
      if (!thread) return res.status(404).json({ error: '会话不存在或已过期，请新建会话。' })
      if (thread.messages.length && (thread.toolScenario || AUTO_TOOL_SCENARIO) !== toolScenario) {
        return res.status(409).json({ error: '当前会话的工具模式不可更改，请新建会话。', code: 'THREAD_TOOLS_MISMATCH' })
      }
      let resolved
      let mcpServers = {}
      try {
        if (req.body?.customModel !== undefined || req.body?.modelSelection !== undefined) {
          throw new CustomModelConfigError('CUSTOM_MODEL_INVALID', '请在工作台中保存并选择模型后再发送。')
        }
        if (toolScenario === RUNNER_SCENARIO && !tasks) throw new ToolScenarioError()
        const [model, authorizedServers] = await Promise.all([
          resolveUserModel({ user: req.user, preferences, gatewayService, defaultModel: agent.model, selection: req.body?.model, lookup: customModelLookup }),
          [NO_TOOLS_SCENARIO, RUNNER_SCENARIO].includes(toolScenario) ? undefined : mcpService?.getConfig(req.user),
        ])
        resolved = model
        mcpServers = selectToolScenario(authorizedServers || {}, toolScenario)
      } catch (error) {
        if (error instanceof ToolScenarioError) return res.status(400).json({ error: error.message, code: error.code })
        if (error instanceof CustomModelConfigError || (error instanceof GatewayConfigError && ['MODEL_INVALID', 'NO_MODEL'].includes(error.code))) return res.status(400).json({ error: `消息未发送。${error.message}`, code: error.code, contextPreserved: true })
        return res.status(503).json({ contextPreserved: true, error: error instanceof McpConfigError
          ? error.message : '无法获取用户 AI 网关配置，请检查服务设置。' })
      }
      if (closing) return res.status(503).end()
      const { customModel, gateway, modelSelection } = resolved
      thread.model = customModel?.model || gateway?.model || agent.model
      thread.modelSelection = modelSelection
      if (!thread.messages.length) {
        thread.title = message.trim().slice(0, 60) || '[图片]'
        thread.toolScenario = toolScenario
      }
      const runId = randomUUID()
      thread.activeRunId = runId
      thread.messages.push({ id: runId, role: 'user', content: message.trim(), createdAt: Date.now(),
        ...(images.length && { imageCount: images.length }) })
      thread.updatedAt = Date.now()
      await store.save(thread)
      const sdkStore = store.sessionStore(threadId)
      const run = createRun(runId)
      const { controller, steps, send } = run
      active.set(threadId, run)
      if (closing) controller.abort()
      const timeout = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
      const stopWatching = store.watchStop?.(threadId, runId, () => controller.abort())
      let done = false
      let assistant
      const startedAt = thread.updatedAt
      let lastCheckpoint = Date.now()
      let failure
      let runnerTools
      try {
        run.subscribe(req, res)
        controller.signal.throwIfAborted()
        if (tasks && useRunnerTools(toolScenario, message, thread)) {
          runnerTools = createRunnerChatTools({ hub, tasks, user: req.user, thread, message, signal: controller.signal, mcpService })
        }
        for await (const event of agent.streamAnswer({
          threadId, message: message.trim() || '请分析图片。', images, signal: controller.signal, gateway, customModel,
          mcpServers, toolScenario, runnerTools, sessionId: thread.sessionId, sessionStore: sdkStore,
          onSession: async (id) => { thread.sessionId = id },
        })) {
          controller.signal.throwIfAborted()
          // Keep only the safe display fields, never the SDK ID, input, output or reasoning.
          if (event.type === 'tool') {
            const { step, label, status, durationMs } = event
            const update = { step, label, status, durationMs }
            if (status === 'running' && step === steps.length + 1) steps.push(update)
            else if (steps[step - 1]?.status === 'running') steps[step - 1] = update
            else continue
            send({ type: 'tool', ...update })
          }
          if (event.type === 'delta') {
            if (!assistant) {
              assistant = { id: randomUUID(), role: 'assistant', content: '', createdAt: Date.now() }
              run.assistant = assistant
              thread.messages.push(assistant)
            }
            assistant.content += event.content
            send({ type: 'delta', content: event.content })
            if (Date.now() - lastCheckpoint >= 1000) {
              thread.updatedAt = Date.now()
              try { await store.save(thread) }
              catch { throw Object.assign(new Error('Session checkpoint failed'), { code: 'SESSION_STORAGE_FAILED' }) }
              lastCheckpoint = Date.now()
            }
          }
          if (event.type === 'done') { done = true; break }
        }
        if (!done) throw new Error('missing terminal result')
      } catch (error) {
        failure = { type: 'error', contextPreserved: controller.signal.aborted, message: controller.signal.aborted
          ? controller.signal.reason?.message === 'timeout' ? '生成超时，已保留会话上下文，可继续提问。' : '已停止生成，已保留会话上下文，可继续提问。'
          : error.code === 'SESSION_STORAGE_FAILED'
            ? '会话上下文保存失败，已重置上下文，请新建对话后重试。'
            : error.code === 'UPSTREAM_UNAVAILABLE'
              ? upstreamFailureMessage(error, images.length > 0)
              : '模型调用失败，请检查服务端认证、模型配置或网络连接。上下文已重置。' }
      } finally {
        if (!done && !controller.signal.aborted) { agent.clearThread(threadId); thread.sessionId = null }
        if (assistant && !done && !controller.signal.aborted) assistant.error = true
        if (failure) thread.messages.push({ id: randomUUID(), role: 'notice', content: failure.message, createdAt: Date.now() })
        thread.updatedAt = Date.now()
        if (assistant && steps.length) {
          assistant.steps = steps.map(step => step.status === 'running' ? { ...step, status: 'interrupted' } : step)
          assistant.elapsedMs = thread.updatedAt - startedAt
          if (!done) assistant.interrupted = true
        }
        delete thread.activeRunId
        stopWatching?.()
        clearTimeout(timeout)
        await runnerTools?.instance.close().catch(() => {})
        try {
          await sdkStore.flush()
          // Keep the original card state for the fallback save if committing this answer fails.
          const publish = runnerTools && done && !failure && assistant && !controller.signal.aborted
          const snapshot = publish ? structuredClone(thread) : thread
          const runnerCard = publish ? runnerTools.commit(snapshot) : undefined
          await store.save(snapshot)
          send(failure || { type: 'done', runnerCard })
        } catch {
          thread.sessionId = null
          agent.clearThread(threadId)
          await store.save(thread).catch(() => {})
          send({ type: 'error', contextPreserved: false, message: '会话保存失败，请稍后重试，当前回答可能未保存，请新建对话。' })
        } finally {
          active.delete(threadId)
          run.close()
        }
      }
    } finally { await store.end(threadId) }
  }))
  return {
    router,
    async close() {
      closing = true
      for (const { controller } of active.values()) controller.abort()
      await Promise.allSettled([...pending])
      if (!sessionStore) store.close()
    },
  }
}
