import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { guardedPath } from './worktree.js'

const formats = new Map([
  ['.svg', 'svg+xml'], ['.ico', 'x-icon'], ['.png', 'png'], ['.webp', 'webp'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'],
])
const candidates = [
  'favicon', 'public/favicon', 'static/favicon', 'web/public/favicon', 'src/favicon',
  'app/favicon', 'app/icon', 'src/app/favicon', 'src/app/icon', 'assets/icon', 'public/icon',
  'public/apple-touch-icon', 'desktop/icon', 'src/assets/logo', 'public/logo', 'miniprogram/assets/logo',
]

async function readAsset(root: string, relative: string, limit: number) {
  try {
    const file = await guardedPath(root, relative)
    const stat = await lstat(file)
    if (!stat.isFile() || !stat.size || stat.size > limit) return
    const handle = await open(file, 'r')
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size))
      if (bytesRead === stat.size) return buffer
    } finally { await handle.close() }
  } catch { /* Missing, inaccessible or outside the repository. */ }
}

function declaredIcons(html: string) {
  const icons: string[] = []
  for (const [link] of html.matchAll(/<link\b[^>]{1,2048}>/gi)) {
    const rel = /\srel\s*=\s*["']([^"']+)["']/i.exec(link)?.[1]
    if (!rel || !/(^|\s)(?:apple-touch-)?icon(\s|$)/i.test(rel)) continue
    const href = /\shref\s*=\s*["']([^"'?#]+)/i.exec(link)?.[1]?.trim()
    if (!href || /^(?:\/\/|[a-z]+:)|\\/i.test(href)) continue
    const local = href.replace(/^%PUBLIC_URL%/, '').replace(/^\//, '')
    icons.push(`public/${local}`, local)
    if (icons.length >= 8) break
  }
  return icons
}

// Only read assets inside the configured project. Never fetch a remote URL.
export async function projectIcon(directory: string): Promise<string | undefined> {
  const root = await realpath(directory).catch(() => undefined)
  if (!root) return
  const html = await readAsset(root, 'index.html', 128 * 1024) ?? await readAsset(root, 'public/index.html', 128 * 1024)
  const paths = declaredIcons(html?.toString() ?? '')
  for (const base of candidates) paths.push(base + '.svg', base + '.ico', base + '.png')
  for (const relative of new Set(paths)) {
    const format = formats.get(path.extname(relative).toLowerCase())
    if (!format) continue
    const bytes = await readAsset(root, relative, 512 * 1024)
    if (bytes) return `data:image/${format};base64,${bytes.toString('base64')}`
  }
}

// Only transmit a rasterized thumbnail, never the source file or its metadata.
export async function projectThumbnail(directory: string): Promise<string | undefined> {
  try {
    const source = await projectIcon(directory)
    if (!source) return
    const { default: sharp } = await import('sharp')
    const data = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64')
    const options = { limitInputPixels: 4096 * 4096 }
    let image
    if (source.startsWith('data:image/x-icon;')) {
      const { default: decode } = await import('decode-ico')
      const icon = decode(data).sort((a, b) => Math.abs(a.width - 32) - Math.abs(b.width - 32))[0]
      if (!icon) return
      image = icon.type === 'png' ? sharp(icon.data, options)
        : sharp(Buffer.from(icon.data), { raw: { width: icon.width, height: icon.height, channels: 4 } })
    } else {
      image = sharp(data, options)
    }
    const bytes = await image.resize(32, 32, { fit: 'contain', background: '#0000' })
      .webp({ quality: 80, alphaQuality: 75 }).toBuffer()
    return bytes.length <= 2048 ? bytes.toString('base64') : undefined
  } catch { return undefined }
}
