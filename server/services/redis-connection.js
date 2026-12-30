import { createClient } from 'redis'

export function createRedisConnection({ config, client: suppliedClient, timeoutMs = 2000 } = {}) {
  const client = suppliedClient || createClient({
    socket: { host: config.host, port: config.port, connectTimeout: 1500, reconnectStrategy: false },
    password: config.password, database: config.db,
    disableOfflineQueue: true,
  })
  client.on('error', () => {})
  let connecting
  return {
    async run(command) {
      let timer
      try {
        return await Promise.race([
          (async () => {
            if (!client.isReady) {
              if (!connecting) connecting = client.connect().finally(() => { connecting = undefined })
              await connecting
            }
            return command(client)
          })(),
          new Promise((_, reject) => { timer = setTimeout(() => {
            if (client.isOpen) client.destroy()
            reject(new Error('Redis storage timed out'))
          }, timeoutMs) }),
        ])
      } finally { clearTimeout(timer) }
    },
    close() { if (client.isOpen) client.destroy() },
  }
}
