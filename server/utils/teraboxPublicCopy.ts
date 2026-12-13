import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { H3Event } from 'h3'

export interface PublicVideoCopy {
  path: string
  size: number
  fileKey: string
}

function version(stat: Stats) {
  return createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.mtimeMs].join('/')).digest('hex')
}

// Only the operator can publish copies in this directory. Never use the pasted
// URL, a remote filename, or a provider response as a filesystem path.
export async function getPublicVideoCopy(surl: string): Promise<PublicVideoCopy | undefined> {
  const directory = process.env.TERABOX_PUBLIC_VIDEO_DIR?.trim()
  if (!directory || !isAbsolute(directory) || !/^[a-zA-Z0-9_-]{1,128}$/.test(surl)) return
  const path = join(directory, '1' + surl + '.mp4')
  const stat = await lstat(path).catch(() => undefined)
  if (!stat?.isFile() || stat.size <= 0) return
  return { path, size: stat.size, fileKey: version(stat) }
}

export async function servePublicVideoCopy(event: H3Event, copy: PublicVideoCopy, range?: string) {
  const unavailable = () => createError({ statusCode: 404, statusMessage: 'Video copy changed or unavailable. Reopen the share.' })
  const handle = await open(copy.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
  if (!handle) throw unavailable()
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || version(stat) !== copy.fileKey) throw unavailable()
    const size = stat.size
    let start = 0
    let end = size - 1
    setHeader(event, 'Accept-Ranges', 'bytes')
    setHeader(event, 'Cache-Control', 'no-store')
    setHeader(event, 'X-Content-Type-Options', 'nosniff')
    setHeader(event, 'Content-Type', 'video/mp4')
    if (range) {
      // The segment handler only accepts a single bytes= range.
      const [left, right] = range.slice(6).split('-')
      start = left ? Number(left) : Math.max(0, size - Number(right))
      if (left && right) end = Math.min(end, Number(right))
      if (start > end || start >= size) {
        await handle.close()
        setHeader(event, 'Content-Range', 'bytes */' + size)
        setResponseStatus(event, 416)
        return
      }
      setHeader(event, 'Content-Range', 'bytes ' + start + '-' + end + '/' + size)
      setResponseStatus(event, 206)
    }
    setHeader(event, 'Content-Length', end - start + 1)
    const stream = handle.createReadStream({ start, end, autoClose: true })
    event.node.res.once('close', () => stream.destroy())
    return sendStream(event, stream)
  } catch {
    await handle.close().catch(() => {})
    throw unavailable()
  }
}
