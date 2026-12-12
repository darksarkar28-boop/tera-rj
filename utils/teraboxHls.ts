const SEGMENT_CONCURRENCY = 5
const MAX_PLAYLISTS = 5
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

export type HlsDownloadStage = 'playlist' | 'segments' | 'packaging'

export function teraboxMediaUrl(path: string, base = window.location.origin): string {
  const url = new URL(path, base)
  if (url.origin !== window.location.origin || url.username || url.password || url.hash
    || !/^\?id=[\w-]{32}$/.test(url.search) || !/^\/api\/terabox\/(?:m3u8|segment)$/.test(url.pathname)) {
    throw new Error('The server returned an invalid media link.')
  }
  return url.pathname + url.search
}

function playlistAttribute(line: string, name: string): string | undefined {
  const attribute = line.slice(line.indexOf(':') + 1).match(new RegExp(`(?:^|,)${name}=(?:"([^"]*)"|([^,]*))`))
  return attribute?.[1] ?? attribute?.[2]
}

function masterVariant(lines: string[]): string | undefined {
  const separateAudio = new Set(lines
    .filter(line => line.startsWith('#EXT-X-MEDIA:')
      && playlistAttribute(line, 'TYPE') === 'AUDIO'
      && playlistAttribute(line, 'URI'))
    .map(line => playlistAttribute(line, 'GROUP-ID'))
    .filter(group => group !== undefined))
  let pending: string | undefined
  let best: { url: string; bandwidth: number } | undefined
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = line
    } else if (!line.startsWith('#') && pending) {
      const audioGroup = playlistAttribute(pending, 'AUDIO')
      if (!audioGroup || !separateAudio.has(audioGroup)) {
        const bandwidth = Number(playlistAttribute(pending, 'BANDWIDTH')) || 0
        if (!best || bandwidth > best.bandwidth) best = { url: line, bandwidth }
      }
      pending = undefined
    }
  }
  return best?.url
}

async function segmentUrls(source: string, signal: AbortSignal): Promise<string[]> {
  let path = teraboxMediaUrl(source)
  for (let depth = 0; depth < MAX_PLAYLISTS; depth++) {
    const response = await fetch(path, { signal, redirect: 'error' })
    if (!response.ok) throw new Error('Could not load the video playlist.')
    const lines = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (lines[0] !== '#EXTM3U') throw new Error('The server returned an invalid video playlist.')
    if (lines.some(line => line.startsWith('#EXT-X-SESSION-KEY:'))) {
      throw new Error('Encrypted streams cannot be combined for download. Use the direct link if available.')
    }

    const base = new URL(path, window.location.origin).href
    if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'))) {
      const variant = masterVariant(lines)
      if (!variant) throw new Error('This playlist has no variant with video and audio in the same track.')
      path = teraboxMediaUrl(variant, base)
      continue
    }

    const hasUnsupportedSegments = lines.some(line =>
      /^#EXT-X-(?:MAP:|BYTERANGE:|I-FRAMES-ONLY$|GAP$|DISCONTINUITY$)/.test(line)
      || (line.startsWith('#EXT-X-KEY:') && playlistAttribute(line, 'METHOD') !== 'NONE'))
    if (!lines.includes('#EXT-X-ENDLIST') || hasUnsupportedSegments) {
      throw new Error('This stream format cannot be combined for download. Use the direct download link if available.')
    }
    const segments = lines.filter(line => !line.startsWith('#'))
    if (!segments.length) throw new Error('No video segments were found.')
    return segments.map(segment => teraboxMediaUrl(segment, base))
  }

  throw new Error('The video playlist has too many nested variants.')
}

export async function readTeraboxDownload(response: Response, budget: { remaining: number }, signal: AbortSignal) {
  if (!response.body || response.status !== 200) {
    await response.body?.cancel()
    throw new Error('The download is unavailable. Open the share again to refresh its links.')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  const limit = 'This download exceeds the 512 MiB browser limit. Download original files individually.'
  try {
    if (Number(response.headers.get('content-length')) > budget.remaining) throw new Error(limit)
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > budget.remaining) throw new Error(limit)
      budget.remaining -= value.byteLength
      length += value.byteLength
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  signal.throwIfAborted()
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export async function downloadTeraboxHls(
  source: string,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
): Promise<Blob> {
  signal.throwIfAborted()
  const urls = await segmentUrls(source, signal)
  const chunks: ArrayBuffer[] = []
  const budget = { remaining: MAX_DOWNLOAD_BYTES }
  const batch = new AbortController()
  const pending = AbortSignal.any([signal, batch.signal])
  let cursor = 0
  let done = 0
  progress(0, urls.length)

  async function worker() {
    while (cursor < urls.length) {
      pending.throwIfAborted()
      const index = cursor++
      const response = await fetch(urls[index], { signal: pending, redirect: 'error' })
      const packet = await readTeraboxDownload(response, budget, pending)
      if (packet[0] !== 0x47 || packet.length % 188 !== 0 || (packet.length > 188 && packet[188] !== 0x47)) {
        throw new Error('This stream does not contain MPEG transport stream segments. Use the original file if available.')
      }
      chunks[index] = packet.buffer
      progress(++done, urls.length)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(SEGMENT_CONCURRENCY, urls.length) }, worker))
    signal.throwIfAborted()
    return new Blob(chunks, { type: 'video/mp2t' })
  } finally {
    batch.abort()
  }
}

export async function remuxTsToMp4(
  tsBlob: Blob,
  signal: AbortSignal,
): Promise<{ blob: Blob; extension: '.mp4' | '.ts' }> {
  signal.throwIfAborted()
  const fallback = { blob: tsBlob, extension: '.ts' as const }
  try {
    const { Input, Output, Conversion, MPEG_TS, BlobSource, Mp4OutputFormat, BufferTarget } = await import('mediabunny')
    signal.throwIfAborted()
    const input = new Input({ source: new BlobSource(tsBlob), formats: [MPEG_TS] })
    try {
      const target = new BufferTarget()
      const output = new Output({ format: new Mp4OutputFormat(), target })
      const conversion = await Conversion.init({ input, output, showWarnings: false })
      signal.throwIfAborted()
      if (!conversion.isValid || conversion.discardedTracks.length || !conversion.utilizedTracks.some(t => t.isVideoTrack())) {
        return fallback
      }
      const cancel = () => { void conversion.cancel().catch(() => {}) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await conversion.execute()
        signal.throwIfAborted()
        if (target.buffer?.byteLength) {
          return { blob: new Blob([target.buffer], { type: 'video/mp4' }), extension: '.mp4' }
        }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    } finally {
      input.dispose()
    }
  } catch {
    signal.throwIfAborted()
  }
  return fallback
}

export async function downloadTeraboxMp4(
  source: string,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
  onStage?: (stage: HlsDownloadStage) => void,
): Promise<{ blob: Blob; extension: '.mp4' | '.ts' }> {
  onStage?.('playlist')
  const tsBlob = await downloadTeraboxHls(source, signal, (done, total) => {
    onStage?.('segments')
    progress(done, total)
  })
  onStage?.('packaging')
  return remuxTsToMp4(tsBlob, signal)
}
