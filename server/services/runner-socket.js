import { WebSocketServer } from 'ws'

const MAX_PAYLOAD = 64 * 1024
const PING_MS = 25_000

function reject(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Bad Request'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`)
  socket.destroy()
}

function parseAuthorization(value) {
  const match = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(value || '')
  return match?.[1] || null
}

export function attachRunnerServer(server, { hub, publicOrigin }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false })
  const clients = new Map()
  let closed = false
  const onUpgrade = (request, socket, head) => {
    if (closed || request.url?.split('?')[0] !== '/api/runner-agent/connect') return reject(socket, 400, '{"error":"WebSocket 路径不存在。"}')
    let target
    try { target = new URL(request.url, publicOrigin) } catch { return reject(socket, 400, '{"error":"WebSocket 请求无效。"}') }
    if (target.pathname !== '/api/runner-agent/connect') return reject(socket, 400, '{"error":"WebSocket 路径不存在。"}')
    const device = hub.authenticate(parseAuthorization(request.headers.authorization))
    if (!device) return reject(socket, 401, '{"error":"设备认证失败。"}')
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request, device))
  }
  server.on('upgrade', onUpgrade)
  wss.on('connection', (ws, request, device) => {
    ws.supportsGateway = request.headers['x-runner-gateway'] === '1'
    ws.supportsProfile = request.headers['x-runner-profile'] === '1'
    const prior = clients.get(device.id)
    if (prior && prior !== ws) { try { prior.terminate() } catch {} }
    clients.set(device.id, ws)
    ws.isAlive = true
    hub.bindSocket(device, ws)
    ws.on('pong', () => { ws.isAlive = true })
    ws.on('message', (data, isBinary) => {
      if (clients.get(device.id) !== ws) return protocolError(ws, device, '连接已被替换。')
      if (isBinary) return protocolError(ws, device, '不支持二进制消息。')
      let message
      try { message = JSON.parse(data.toString('utf8')) } catch { return protocolError(ws, device, 'JSON 消息无效。') }
      const handle = async () => {
        if (clients.get(device.id) !== ws || ws.readyState !== ws.OPEN) return
        const result = await hub.receiveSocketMessage(device, ws, message)
        if (result.error) protocolError(ws, device, result.error)
      }
      // Preserve replay order when a batch needs to load its task from Redis.
      ws.processing = (ws.processing || Promise.resolve()).then(handle).catch(() => protocolError(ws, device, '处理 Runner 消息失败。'))
    })
    ws.on('error', () => {})
    ws.on('close', () => {
      if (clients.get(device.id) === ws) clients.delete(device.id)
      hub.unbindSocket(device, ws)
    })
  })
  const heartbeat = setInterval(() => {
    for (const ws of clients.values()) {
      if (ws.isAlive === false) { ws.terminate(); continue }
      ws.isAlive = false
      ws.ping()
    }
  }, PING_MS)
  heartbeat.unref()
  function protocolError(ws, device, error) {
    try { ws.send(JSON.stringify({ type: 'error', error })); setTimeout(() => ws.terminate(), 0).unref() } catch { ws.terminate() }
    hub.unbindSocket(device, ws)
  }
  return {
    close() {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      server.off('upgrade', onUpgrade)
      for (const ws of clients.values()) { try { ws.terminate() } catch {} }
      clients.clear()
      wss.close()
    },
  }
}
