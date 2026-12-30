import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startRunner } from './runtime.js'
import { loadConfig, pairDevice } from './setup.js'

function usage(): never {
  console.error('Usage:\n  npm start\n  npm run pair -- --config <runner.config.json> --code <pairing-code>\n  npm start -- --config <runner.config.json>')
  process.exit(2)
}

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name)
  return at >= 0 ? process.argv[at + 1] : undefined
}

async function main(): Promise<void> {
  const command = process.argv[2]
  if (command === 'start' && process.argv.length === 3) {
    if (import.meta.url.endsWith('.ts')) throw new Error('图形设置请使用 npm start；无界面开发请指定 --config runner.config.json。')
    const { default: electron } = await import('electron')
    const desktop = spawn(String(electron), [fileURLToPath(new URL('../dist/settings.js', import.meta.url))], { stdio: 'inherit' })
    desktop.on('error', (error) => { console.error(error.message); process.exitCode = 1 })
    desktop.on('exit', (code) => { process.exitCode = code ?? 1 })
    process.once('SIGINT', () => desktop.kill('SIGINT'))
    process.once('SIGTERM', () => desktop.kill('SIGTERM'))
    return
  }
  const configPath = argument('--config')
  if ((command !== 'pair' && command !== 'start') || !configPath) usage()
  const { config, dataDir } = await loadConfig(configPath)
  if (command === 'pair') {
    const code = argument('--code')
    if (!code) usage()
    const deviceId = await pairDevice(config, dataDir, code)
    console.log(`Paired device ${deviceId}. Token saved at ${dataDir} with mode 0600.`)
    return
  }
  const { stop } = await startRunner(config, dataDir, (status) => {
    if (status === 'connected') console.log('Runner connected to Hub')
    if (status === 'unsupported') {
      console.error('Upgrade the workspace Hub to support Runner profile synchronization.')
      process.exitCode = 1
    }
    if (status === 'invalid' || status === 'failed') {
      console.error(status === 'invalid' ? 'Hub rejected the saved device token. Pair again with a new code.' : 'Runner protocol/state failure')
      process.exitCode = 1
    }
  })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
