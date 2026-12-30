import express from 'express'
import { pipeline } from 'node:stream/promises'
import { requestRunnerModel } from '../services/runner-model-client.js'
import { RunnerHubError } from '../services/runner-hub.js'

function failure(res, status, message) {
  if (res.destroyed) return
  if (res.headersSent) return res.destroy()
  res.status(status).json({ type: 'error', error: { type: status === 403 ? 'permission_error' : 'api_error', message } })
}

// Expand only this turn's user text, not tool results, SDK side requests or older prompts.
// Rebuild the blocks for every retry, token count and subsequent tool step in the same run.
function attachImages(messages, { images, imageMarker }) {
  if (!imageMarker) return
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    if (!Array.isArray(blocks)) continue
    const index = blocks.findIndex(block => block?.type === 'text' && typeof block.text === 'string' && block.text.includes(imageMarker))
    if (index === -1) continue
    const block = blocks[index]
    const text = block.text.replace(`${imageMarker}\n`, '').replace(imageMarker, '')
    const pictures = images.map(({ type, data }) => ({ type: 'image', source: { type: 'base64', media_type: type, data } }))
    blocks.splice(index, 1, ...pictures, { ...block, text })
    message.content = blocks
    return
  }
}

export function createRunnerModelRouter(hub) {
  const router = express.Router()
  const parse = express.json({ limit: '8mb', inflate: false })
  function authorize(req, res, next) {
    res.set({ 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    const token = /^Bearer ([\w-]{43})$/.exec(req.get('authorization') || '')?.[1]
    try {
      res.locals.gateway = hub.authorizeModel(req.params.taskId, token)
    } catch {
      return failure(res, 403, '任务模型授权无效或已过期，请重新派发任务。')
    }
    next()
  }

  router.post('/:taskId/input', authorize, (req, res) => {
    res.json({ inputs: hub.claimInput(req.params.taskId) })
  })

  router.post('/:taskId/managed/:operation(list|call)', authorize, express.json({ limit: '1kb', inflate: false }), async (req, res) => {
    const { managed, signal } = res.locals.gateway
    if (!managed) return failure(res, 403, '本任务未选择 Managed 服务。')
    const disconnect = new AbortController()
    res.once('close', () => disconnect.abort())
    const requestSignal = AbortSignal.any([signal, disconnect.signal, AbortSignal.timeout(35_000)])
    try {
      if (req.params.operation === 'list') return res.json({ services: await managed.list(requestSignal) })
      if (typeof req.body?.requestId !== 'string' || Object.keys(req.body).length !== 1) return failure(res, 400, 'Managed 调用必须仅提供审批 ID。')
      res.json({ content: await managed.call(req.body.requestId, requestSignal) })
    } catch (error) {
      if (error instanceof RunnerHubError) return failure(res, error.status, error.message)
      failure(res, signal.aborted ? 403 : 502, 'Managed MCP 服务请求失败，请检查服务和授权。')
    }
  })

  // Only these two Messages operations are allowed. Never forward a client URL, cookies or credentials.
  for (const path of ['/messages', '/messages/count_tokens']) {
    router.post(`/:taskId/v1${path}`, authorize, parse, async (req, res) => {
      const { signal } = res.locals.gateway
      if (!Array.isArray(req.body?.messages) || !req.body.messages.length) return failure(res, 400, '模型请求格式无效。')
      const disconnect = new AbortController()
      res.once('close', () => disconnect.abort())
      const requestSignal = AbortSignal.any([signal, disconnect.signal, AbortSignal.timeout(180_000)])
      try {
        attachImages(req.body.messages, res.locals.gateway)
        const upstream = await requestRunnerModel(res.locals.gateway, req.body, {
          path, signal: requestSignal, beta: req.get('anthropic-beta'),
        })
        const type = upstream.headers.get('content-type')?.split(';')[0].trim()
        if (!upstream.ok || !upstream.body || !['application/json', 'text/event-stream'].includes(type)) {
          await upstream.body?.cancel()
          const status = upstream.ok ? 502 : upstream.status
          const message = [401, 403].includes(status) ? '模型服务拒绝访问，请检查模型权限。' : `模型服务请求失败（HTTP ${status}）。`
          return failure(res, status === 401 ? 403 : status, message)
        }
        res.type(type)
        await pipeline(upstream.body, res, { signal: requestSignal })
      } catch {
        failure(res, signal.aborted ? 403 : 502, signal.aborted ? '任务模型授权已结束。' : '工作台无法连接模型服务。')
      }
    })
  }
  return router
}
