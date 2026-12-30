import express from 'express'
import { createChatRouter } from './routes/chat.js'
import { createRunnerRouter, createRunnerAgentRouter } from './routes/runner.js'
import { createRunnerModelRouter } from './routes/runner-model.js'
import { createRunnerHub } from './services/runner-hub.js'
import { attachRunnerServer } from './services/runner-socket.js'

// The host supplies authentication and services. requireAuth must set req.user.
export function createApp({
  auth, publicOrigin, agent, gatewayService, preferences, mcpService, sessionStore,
  runnerHub, directoryClient, handoffStore, quickCommands = async () => [],
}) {
  if (!auth?.router || typeof auth.requireAuth !== 'function') throw new TypeError('Authentication is required')
  const origin = new URL(publicOrigin).origin
  const app = express()
  app.disable('x-powered-by')
  const hub = runnerHub || createRunnerHub()
  const chat = createChatRouter({ agent, gatewayService, preferences, mcpService, sessionStore, hub })
  const runner = createRunnerRouter({
    hub, gatewayService, preferences, mcpService, defaultModel: agent?.model,
    directoryClient, handoffStore, quickCommands,
  })
  const runnerAgent = createRunnerAgentRouter({ hub })
  const parseJson = express.json({ limit: '64kb' })
  app.use('/api/auth', parseJson, auth.router)
  app.use('/api/chat', auth.requireAuth, chat.router)
  app.use('/api/runner', auth.requireAuth, runner.router)
  app.use('/api/runner-agent/model', createRunnerModelRouter(hub))
  app.use('/api/runner-agent', parseJson, runnerAgent.router)
  app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在。' }))
  app.use((error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : 400).json({ error: error.status === 413 ? '请求内容过大。' : '请求格式无效。' })
  })

  let socket
  return {
    app,
    hub,
    attachRunnerServer(server) {
      socket ||= attachRunnerServer(server, { hub, publicOrigin: origin })
      return socket
    },
    async close() {
      await chat.close()
      socket?.close()
      await hub.close()
      await auth.close?.()
      await preferences?.close()
      await sessionStore?.close()
      await handoffStore?.close()
    },
  }
}
