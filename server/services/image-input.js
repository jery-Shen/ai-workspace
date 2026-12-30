export class ImageInputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024

export function readImages(values = []) {
  if (!Array.isArray(values) || values.length > 4) throw new ImageInputError('每轮最多添加 4 张图片。')
  let total = 0
  return values.map((value) => {
    const header = typeof value === 'string' && /^data:(image\/(?:png|jpeg|webp));base64,/.exec(value)
    if (!header) throw new ImageInputError('请使用 PNG、JPEG 或 WebP 图片。')
    const data = value.slice(header[0].length)
    const bytes = Buffer.from(data, 'base64')
    total += bytes.length
    if (total > MAX_IMAGE_BYTES) throw new ImageInputError('每轮图片合计不能超过 4 MiB。', 413)
    const type = header[1]
    const valid = type === 'image/png' ? bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.toString('latin1', 12, 16) === 'IHDR'
      : type === 'image/jpeg' ? bytes.toString('hex', 0, 3) === 'ffd8ff'
        : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    if (!valid || bytes.toString('base64') !== data) throw new ImageInputError('图片数据或格式无效，请重新粘贴。')
    return { type, data }
  })
}
