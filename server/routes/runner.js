import express from 'express'
import { RunnerHubError } from '../services/runner-hub.js'
import { authorizedManagedServices } from '../services/runner-managed.js'
import { createRunnerTaskService } from '../services/runner-task-service.js'
import { createRunnerHandoffs } from '../services/runner-handoffs.js'
import { ImageInputError, readImages } from '../services/image-input.js'

function route(handler) {
  return async (req, res, next) => {
    try { await handler(req, res) }
    catch (error) {
      if (res.destroyed) return
      if (error instanceof RunnerHubError || error instanceof ImageInputError) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  }
}

export function createRunnerRouter({ hub, gatewayService, preferences, mcpService, defaultModel, directoryClient, handoffStore, quickCommands } = {}) {
  if (!hub) throw new Error('Runner hub is required')
  const taskService = createRunnerTaskService({ hub, gatewayService, preferences, mcpService, defaultModel })
  // Capture identity only, not the HTTP request or its raw image body.
  function resolverFor(user, ids) {
    return images => taskService.resolveGateway(user, ids, images)
  }
  const router = express.Router()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  // Only authenticated task inputs need space for 4 MiB of base64-encoded screenshots.
  const parseInput = express.json({ limit: '6mb', inflate: false })
  router.get('/quick-commands', route(async (req, res) => {
    const { scene = 'followup', deviceId, repoId } = req.query
    if (!['followup', 'dispatch'].includes(scene)) throw new RunnerHubError('无效的快捷指令场景。')
    if (deviceId === undefined && repoId === undefined) return res.json({ commands: await quickCommands(scene) })
    if (typeof deviceId !== 'string' || typeof repoId !== 'string') throw new RunnerHubError('请选择仓库。')
    const project = hub.listProjectCommands(req.user.id, deviceId, repoId)
    const [commands, result] = await Promise.all([quickCommands(scene).catch(() => []), project])
    res.json({ commands, projectCommands: result.commands.filter(item => item.scene === scene), projectStatus: result.status })
  }))
  router.get('/managed-tools', route(async (req, res) => {
    const services = await authorizedManagedServices(mcpService, req.user)
    res.json({ tools: Object.keys(services).map(id => ({ id, name: id })) })
  }))
  router.post('/tasks', parseInput, route(async (req, res) => {
    res.status(201).json(await taskService.create(req.user, req.body || {}, readImages(req.body?.images)))
  }))
  router.post('/tasks/:id/messages', parseInput, route(async (req, res) => {
    const ids = await hub.taskManagedToolIds(req.user.id, req.params.id)
    const images = readImages(req.body?.images)
    if (images.length && !gatewayService) throw new RunnerHubError('图片输入需要工作台模型网关。', 409)
    res.json(await hub.submitMessage(req.user.id, req.params.id, req.body?.message, images, resolverFor(req.user, ids), req.body?.queued === true))
  }))
  router.delete('/tasks/:id/messages/:messageId', route((req, res) => {
    res.json(hub.withdrawMessage(req.user.id, req.params.id, req.params.messageId))
  }))
  router.use(express.json({ limit: '64kb' }))
  if (handoffStore) {
    const handoffs = createRunnerHandoffs({ hub, taskService, store: handoffStore, directoryClient })
    router.get('/handoffs/users', route(async (req, res) => res.json({ users: await handoffs.search(req.query.q) })))
    router.get('/handoffs', route(async (req, res) => res.json({ handoffs: await handoffs.list(req.user) })))
    router.get('/handoffs/:id', route(async (req, res) => res.json({ handoff: await handoffs.get(req.user, req.params.id) })))
    router.post('/tasks/:id/handoffs/preview', route(async (req, res) => res.json(await handoffs.preview(req.user, req.params.id))))
    router.post('/tasks/:id/handoffs/summary', route(async (req, res) => {
      const controller = new AbortController()
      res.once('close', () => controller.abort())
      const summary = await handoffs.summary(req.user, req.params.id, req.body?.kind, controller.signal)
      if (!res.destroyed) res.json({ summary })
    }))
    router.post('/tasks/:id/handoffs', route(async (req, res) => res.json({ handoff: await handoffs.publish(req.user, req.params.id, req.body || {}) })))
    for (const action of ['accept', 'retry', 'cancel', 'reject']) {
      router.post(`/handoffs/:id/${action}`, route(async (req, res) => res.json({ handoff: await handoffs[action](req.user, req.params.id, req.body || {}) })))
    }
  }
  router.post('/pairings', route((req, res) => res.status(201).json(hub.createPairing(req.user.id))))
  router.get('/devices', route((req, res) => res.json({ ...hub.listDevices(req.user.id), modelGateway: Boolean(gatewayService), imageInput: Boolean(gatewayService), autoEdit: true })))
  router.get('/devices/:id/project-icon', route((req, res) => {
    const image = hub.projectIcon(req.user.id, req.params.id, req.query.repoId, req.query.v)
    res.set({ 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }).type('image/webp').send(image)
  }))
  router.get('/devices/:id/tools', route((req, res) => res.json(hub.listTools(req.user.id, req.params.id))))
  router.post('/devices/:id/tools', route((req, res) => res.status(201).json(hub.changeTools(req.user.id, req.params.id, undefined, req.body, true))))
  router.put('/devices/:id/tools/:toolId', route((req, res) => res.json(hub.changeTools(req.user.id, req.params.id, req.params.toolId, req.body))))
  router.delete('/devices/:id/tools/:toolId', route((req, res) => res.json(hub.deleteTool(req.user.id, req.params.id, req.params.toolId))))
  router.post('/devices/:id/tools/:toolId/test', route(async (req, res) => res.json(await hub.testTool(req.user.id, req.params.id, req.params.toolId))))
  router.delete('/devices/:id', route((req, res) => res.json(hub.removeDevice(req.user.id, req.params.id))))
  router.get('/tasks', route(async (req, res) => res.json(await hub.listTasks(req.user.id))))
  router.get('/tasks/:id', route(async (req, res) => res.json(await hub.getTask(req.user.id, req.params.id, req.query.afterSeq ?? 0))))
  router.post('/tasks/:id/stop', route((req, res) => res.json(hub.stop(req.user.id, req.params.id))))
  router.post('/tasks/:id/approvals/:requestId', route((req, res) => res.json(hub.approval(req.user.id, req.params.id, req.params.requestId, req.body?.allow))))
  return { router }
}

export function createRunnerAgentRouter({ hub, pairLimiter } = {}) {
  if (!hub) throw new Error('Runner hub is required')
  const router = express.Router()
  const attempts = new Map()
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  router.post('/pair', route((req, res) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown'
    const current = Date.now()
    const record = attempts.get(key) || { count: 0, resetAt: current + 60_000 }
    if (record.resetAt <= current) { record.count = 0; record.resetAt = current + 60_000 }
    record.count += 1
    attempts.set(key, record)
    if (record.count > (pairLimiter || 12)) throw new RunnerHubError('配对请求过于频繁。', 429)
    return res.status(201).json(hub.pair(req.body || {}))
  }))
  return { router }
}
