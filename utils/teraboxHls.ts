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

function masterVariant(lines: string[], allowSeparate: boolean) {
  const audioGroups = new Map<string, string | undefined>()
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:') || playlistAttribute(line, 'TYPE') !== 'AUDIO') continue
    const group = playlistAttribute(line, 'GROUP-ID')
    const url = playlistAttribute(line, 'URI')
    if (group && url !== '' && (!audioGroups.has(group) || playlistAttribute(line, 'DEFAULT') === 'YES')) {
      audioGroups.set(group, url)
    }
  }
  let pending: string | undefined
  let best: { url: string; bandwidth: number; audio?: string } | undefined
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = line
    } else if (!line.startsWith('#') && pending) {
      const group = playlistAttribute(pending, 'AUDIO')
      if (group && !audioGroups.has(group)) {
        pending = undefined
        continue
      }
      const audio = audioGroups.get(group ?? '')
      const bandwidth = Number(playlistAttribute(pending, 'BANDWIDTH')) || 0
      if ((!audio || allowSeparate) && (!best || bandwidth > best.bandwidth)) {
        best = { url: line, bandwidth, audio }
      }
      pending = undefined
    }
  }
  return best
}

export async function teraboxPlaylist(
  source: string, signal: AbortSignal, expectedDuration?: number, mp4 = false,
) {
  let audioUrl: string | undefined
  let path = teraboxMediaUrl(source)
  for (let depth = 0; depth < MAX_PLAYLISTS; depth++) {
    signal.throwIfAborted()
    const response = await fetch(path, { signal, redirect: 'error' })
    if (!response.ok) throw new Error('Could not load the video playlist.')
    const lines = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (lines[0] !== '#EXTM3U') throw new Error('The server returned an invalid video playlist.')
    if (lines.some(line => line.startsWith('#EXT-X-SESSION-KEY:'))) {
      throw new Error('Encrypted streams cannot be combined for download. Use the direct link if available.')
    }

    const base = new URL(path, window.location.origin).href
    if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'))) {
      const variant = masterVariant(lines, mp4)
      if (!variant) throw new Error('This playlist has no compatible video and audio pair. Try MP4 or the original file.')
      if (variant.audio) audioUrl = teraboxMediaUrl(variant.audio, base)
      path = teraboxMediaUrl(variant.url, base)
      continue
    }

    const maps = lines.filter(line => line.startsWith('#EXT-X-MAP:'))
    const init = maps.length ? playlistAttribute(maps[0], 'URI') : undefined
    if (maps.length && (!mp4 || maps.length > 1 || !init || playlistAttribute(maps[0], 'BYTERANGE'))) {
      throw new Error('This initialization segment requires the original file.')
    }
    const hasUnsupportedSegments = lines.some(line =>
      /^#EXT-X-(?:BYTERANGE:|I-FRAMES-ONLY$|GAP$|DISCONTINUITY$)/.test(line)
      || (line.startsWith('#EXT-X-KEY:') && playlistAttribute(line, 'METHOD') !== 'NONE'))
    if (!lines.includes('#EXT-X-ENDLIST') || hasUnsupportedSegments) {
      throw new Error('This stream format cannot be combined for download. Use the direct download link if available.')
    }
    const segments = lines.filter(line => !line.startsWith('#'))
    if (!segments.length) throw new Error('No video segments were found.')
    if (mp4) {
      const timed = lines.filter(line => !line.startsWith('#') || line.startsWith('#EXTINF:'))
      if (timed.length !== segments.length * 2 || timed.some((line, i) => line.startsWith('#EXTINF:') !== (i % 2 === 0))) {
        throw new Error('The playlist has a missing segment or duration.')
      }
    }
    const durations = lines.filter(line => line.startsWith('#EXTINF:'))
      .map(line => Number(line.slice(8).split(',')[0]))
    const duration = durations.length === segments.length && durations.every(n => Number.isFinite(n) && n > 0)
      ? durations.reduce((total, n) => total + n, 0) : undefined
    if ((mp4 && !duration) || (expectedDuration && (!duration || duration < expectedDuration - Math.max(1, expectedDuration * 0.001)))) {
      throw new Error('The playlist does not cover the video duration. Try another quality or the original file.')
    }
    const sequence = lines.find(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) ?? ''
    return {
      urls: segments.map(segment => teraboxMediaUrl(segment, base)),
      duration, durations, audioUrl,
      initUrl: init ? teraboxMediaUrl(init, base) : undefined,
      layout: JSON.stringify([sequence, durations, Boolean(init)]),
    }
  }

  throw new Error('The video playlist has too many nested variants.')
}

class UnsupportedStream extends Error {}
export class TeraboxTransferError extends Error {}

export async function readTeraboxDownload(
  response: Response, budget: { remaining: number }, signal: AbortSignal,
  limit = 'This download exceeds the 512 MiB browser limit. Download original files individually.',
) {
  if (!response.body || response.status !== 200) {
    await response.body?.cancel()
    throw new TeraboxTransferError('The download is unavailable. Open the share again to refresh its links.')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    if (Number(response.headers.get('content-length')) > budget.remaining) throw new UnsupportedStream(limit)
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > budget.remaining) throw new UnsupportedStream(limit)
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
  const declared = Number(response.headers.get('content-length'))
  if (declared && !response.headers.has('content-encoding') && length !== declared) {
    throw new TeraboxTransferError('The download was interrupted.')
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function transportPacket(url: string, signal: AbortSignal, budget?: { remaining: number }) {
  const response = await fetch(teraboxMediaUrl(url), { signal, redirect: 'error' })
  const packet = await readTeraboxDownload(response, budget ?? { remaining: 32 * 1024 * 1024 }, signal,
    budget ? undefined : 'This segment exceeds 32 MiB. Use the original file instead.')
  if (packet[0] !== 0x47 || packet.length % 188 !== 0 || (packet.length > 188 && packet[188] !== 0x47)) {
    throw new UnsupportedStream('This stream does not contain MPEG transport stream segments. Use the original file if available.')
  }
  return packet
}

export async function downloadTeraboxHls(
  source: string,
  signal: AbortSignal,
  progress: (done: number, total: number, bytes?: number) => void,
  expectedDuration?: number,
  prepared?: Awaited<ReturnType<typeof teraboxPlaylist>>,
): Promise<Blob> {
  signal.throwIfAborted()
  const { urls, audioUrl, initUrl } = prepared ?? await teraboxPlaylist(source, signal, expectedDuration)
  if (audioUrl || initUrl) throw new Error('This source requires MP4 packaging.')
  const chunks: ArrayBuffer[] = []
  const budget = { remaining: MAX_DOWNLOAD_BYTES }
  const batch = new AbortController()
  const pending = AbortSignal.any([signal, batch.signal])
  let cursor = 0
  let done = 0
  let bytes = 0
  progress(0, urls.length)

  async function worker() {
    while (cursor < urls.length) {
      pending.throwIfAborted()
      const index = cursor++
      const packet = await transportPacket(urls[index], pending, budget)
      chunks[index] = packet.buffer
      bytes += packet.byteLength
      progress(++done, urls.length, bytes)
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

export interface DiskExport {
  source: string
  signal: AbortSignal
  duration?: number
  writer: Pick<FileSystemWritableFileStream, 'write' | 'close' | 'abort'>
  renew: () => Promise<string>
  waitForResume: (interrupted: boolean) => Promise<void>
  progress: (done: number, total: number, bytes?: number) => void
}

export async function saveTeraboxStream(options: DiskExport) {
  const { source, signal, duration, writer, renew, waitForResume, progress } = options
  try {
    signal.throwIfAborted()
    let playlist = await teraboxPlaylist(source, signal, duration)
    if (!playlist.duration) throw new Error('Cannot verify the stream timing. Try the original file.')
    let previous: Uint8Array | undefined
    const total = playlist.urls.length
    let bytes = 0
    progress(0, total)
    for (let i = 0; i < total; i++) {
      await waitForResume(false)
      signal.throwIfAborted()
      let packet: Uint8Array<ArrayBuffer>
      try {
        packet = await transportPacket(playlist.urls[i], signal)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof UnsupportedStream) throw error
        if (error instanceof TypeError) await waitForResume(true)
        signal.throwIfAborted()
        const fresh = await teraboxPlaylist(await renew(), signal, duration)
        if (fresh.layout !== playlist.layout || fresh.urls.length !== total) {
          throw new Error('The stream layout changed. Restart the download.')
        }
        if (previous) {
          const overlap = await transportPacket(fresh.urls[i - 1], signal)
          if (previous.length !== overlap.length || !previous.every((byte, j) => byte === overlap[j])) {
            throw new Error('The stream changed. Restart the download.')
          }
        }
        playlist = fresh
        packet = await transportPacket(playlist.urls[i], signal)
      }
      signal.throwIfAborted()
      await writer.write(packet)
      previous = packet
      bytes += packet.byteLength
      progress(i + 1, total, bytes)
    }
    signal.throwIfAborted()
    await writer.close()
  } catch (error) {
    await writer.abort().catch(() => {})
    throw error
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
      const conversion = await Conversion.init({ input, output, copy: { mode: 'forced' }, showWarnings: false })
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
  progress: (done: number, total: number, bytes?: number) => void,
  onStage?: (stage: HlsDownloadStage) => void,
  expectedDuration?: number,
  prepared?: Awaited<ReturnType<typeof teraboxPlaylist>>,
): Promise<{ blob: Blob; extension: '.mp4' | '.ts' }> {
  onStage?.('playlist')
  const tsBlob = await downloadTeraboxHls(source, signal, (done, total, bytes) => {
    onStage?.('segments')
    progress(done, total, bytes)
  }, expectedDuration, prepared)
  onStage?.('packaging')
  return remuxTsToMp4(tsBlob, signal)
}
