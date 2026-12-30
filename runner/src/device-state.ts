import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { DeviceCredentials } from './protocol.js'

const credentialsName = 'credentials.json'
const stateName = 'state.json'

function fail(message: string): never { throw new Error(`Runner configuration error: ${message}`) }

export function validateHubUrl(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { return fail('hubUrl must be an absolute URL') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail('hubUrl must use HTTP or HTTPS')
  }
  if (url.username || url.password || url.hash || url.search) fail('hubUrl must not include credentials, a query, or a fragment')
  return url
}

export async function writePrivateJson(dataDir: string, name: string, value: unknown): Promise<void> {
  const file = path.join(dataDir, name)
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  await rename(temporary, file)
}

async function readPrivateJson<T>(dataDir: string, name: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path.join(dataDir, name), 'utf8')) as T } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export type SavedCredentials = DeviceCredentials & { binding: string; profileBinding?: string }
export const loadCredentials = (dataDir: string) => readPrivateJson<SavedCredentials>(dataDir, credentialsName)
export const saveCredentials = (dataDir: string, credentials: SavedCredentials) => writePrivateJson(dataDir, credentialsName, credentials)
export const loadState = <T>(dataDir: string) => readPrivateJson<T>(dataDir, stateName)
export const saveState = <T>(dataDir: string, state: T) => writePrivateJson(dataDir, stateName, state)
