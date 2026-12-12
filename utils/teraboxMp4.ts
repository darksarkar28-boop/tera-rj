import {
  downloadTeraboxMp4, MAX_DOWNLOAD_BYTES, readTeraboxDownload, teraboxMediaUrl, teraboxPlaylist, TeraboxTransferError,
  type DiskExport, type HlsDownloadStage,
} from '~/utils/teraboxHls'

type Playlist = Awaited<ReturnType<typeof teraboxPlaylist>>
type ExportOptions = Omit<DiskExport, 'writer'> & {
  writer?: DiskExport['writer']
  onStage: (stage: HlsDownloadStage) => void
  onOutput?: (size: number) => void
}

async function getTracks(video: Playlist, signal: AbortSignal) {
  if (!video.duration) throw new Error('The video playlist is missing its timing information.')
  if (!video.audioUrl) return [video]
  const audio = await teraboxPlaylist(video.audioUrl, signal, video.duration, true)
  if (audio.audioUrl || !audio.duration || Math.abs(video.duration - audio.duration) > Math.max(1, video.duration * 0.001)) {
    throw new Error('The audio and video playlists have different durations. Try the original file.')
  }
  return [video, audio]
}

function trackManifest(track: Playlist, index: number) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:' + Math.ceil(Math.max(...track.durations))]
  if (track.initUrl) lines.push('#EXT-X-MAP:URI="' + index + '-init.mp4"')
  const suffix = track.initUrl ? '.m4s' : '.ts'
  track.durations.forEach((duration, i) => {
    lines.push('#EXTINF:' + duration + ',', index + '-' + i + suffix)
  })
  return lines.concat('#EXT-X-ENDLIST', '').join('\n')
}

const splitManifest = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="1.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"',
  '0.m3u8',
  '',
].join('\n')

function segmentReader(tracks: Playlist[], options: ExportOptions, signal: AbortSignal) {
  const { progress, waitForResume, writer, renew, duration } = options
  const budget = { remaining: MAX_DOWNLOAD_BYTES }
  const total = tracks.reduce((sum, track) => sum + track.urls.length, 0)
  const completed = new Set<string>()
  const initialization = new Map<number, Uint8Array<ArrayBuffer>>()
  const previous = new Map<number, { index: number; bytes: Uint8Array }>()
  const pending = new Map<string, Promise<{ bytes: Uint8Array<ArrayBuffer> } | { error: unknown }>>()
  let refreshing: Promise<void> | undefined
  let downloaded = 0
  progress(0, total)

  async function fetchPart(url: string) {
    const response = await fetch(teraboxMediaUrl(url), { signal, redirect: 'error' })
    const bytes = await readTeraboxDownload(response, writer ? { remaining: 32 * 1024 * 1024 } : budget, signal,
      writer ? 'This segment exceeds 32 MiB. Try the original file.' : 'MP4 input exceeds 512 MiB. Use Large files or a lower quality.')
    if (!bytes.byteLength) throw new TeraboxTransferError('Empty media segment.')
    return bytes
  }

  async function verifyPart(url: string, bytes: Uint8Array) {
    const overlap = await fetchPart(url)
    if (overlap.length !== bytes.length || !overlap.every((byte, j) => byte === bytes[j])) {
      throw new Error('The stream changed. Restart the download.')
    }
  }

  async function refresh(error: unknown) {
    if (error instanceof TypeError) await waitForResume(true)
    signal.throwIfAborted()
    const next = await getTracks(await teraboxPlaylist(await renew(), signal, duration, true), signal)
    if (next.length !== tracks.length || tracks.some((track, i) => next[i].layout !== track.layout)) {
      throw new Error('The stream layout changed. Restart the download.')
    }
    for (const [i, bytes] of initialization) await verifyPart(next[i].initUrl!, bytes)
    for (const [i, { index, bytes }] of previous) await verifyPart(next[i].urls[index], bytes)
    tracks = next
    pending.clear()
  }

  async function read(trackIndex: number, index: number) {
    await waitForResume(false)
    if (refreshing) await refreshing
    signal.throwIfAborted()
    const track = tracks[trackIndex]
    if (index === -1 && track.initUrl) {
      const bytes = initialization.get(trackIndex) ?? await fetchPart(track.initUrl)
      initialization.set(trackIndex, bytes)
      return bytes
    }
    if (!track.urls[index]) throw new Error('Missing media segment.')
    const windowSize = tracks.length === 1 ? 5 : trackIndex === 0 ? 3 : 2
    for (let j = index; j < Math.min(track.urls.length, index + windowSize); j++) {
      const key = trackIndex + '-' + j
      if (j !== index && (completed.has(key) || pending.size >= 5)) continue
      if (!pending.has(key)) pending.set(key, fetchPart(track.urls[j]).then(bytes => ({ bytes }), error => ({ error })))
    }
    const key = trackIndex + '-' + index
    const request = pending.get(key)!
    const part = await request
    if (pending.get(key) === request) pending.delete(key)
    signal.throwIfAborted()
    let bytes
    if ('error' in part) {
      if (!writer || !(part.error instanceof TypeError || part.error instanceof TeraboxTransferError)) {
        throw part.error
      }
      if (track === tracks[trackIndex]) {
        refreshing ??= refresh(part.error).finally(() => { refreshing = undefined })
        await refreshing
      }
      bytes = await fetchPart(tracks[trackIndex].urls[index])
    } else {
      bytes = part.bytes
    }
    signal.throwIfAborted()
    previous.set(trackIndex, { index, bytes })
    if (!completed.has(key)) {
      downloaded += bytes.byteLength
      completed.add(key)
      progress(completed.size, total, downloaded)
      if (completed.size === total) options.onStage('packaging')
    }
    return bytes
  }

  return { read, complete: () => completed.size === total }
}

async function packageTracks(tracks: Playlist[], options: ExportOptions, signal: AbortSignal) {
  const { BufferSource, CustomPathedSource, Conversion, HLS, MPEG_TS, ADTS, MP4,
    Input, Output, Mp4OutputFormat, BufferTarget, StreamTarget } = await import('mediabunny')
  signal.throwIfAborted()
  const { writer } = options
  const { read, complete } = segmentReader(tracks, options, signal)
  const files = new Map(tracks.map((track, i) => [i + '.m3u8', trackManifest(track, i)]))
  if (tracks.length === 2) files.set('master.m3u8', splitManifest)
  let readError: unknown
  const source = new CustomPathedSource(tracks.length === 2 ? 'master.m3u8' : '0.m3u8', ({ path }) => {
    const manifest = files.get(path)
    if (manifest) return new BufferSource(new TextEncoder().encode(manifest))
    if (readError || signal.aborted) return new BufferSource(new Uint8Array())
    const part = /^([01])-(init|\d+)\.(?:ts|mp4|m4s)$/.exec(path)
    if (!part || !tracks[Number(part[1])]) throw new Error('Unknown media part.')
    return read(Number(part[1]), part[2] === 'init' ? -1 : Number(part[2]))
      .then(bytes => new BufferSource(bytes), error => {
        // A rejecting nested HLS source can reject again when disposed. Resolve it
        // as empty and propagate the original transfer error before any commit.
        readError ??= error
        return new BufferSource(new Uint8Array())
      })
  })
  const input = new Input({ source, formats: [HLS, MPEG_TS, ADTS, MP4] })
  try {
    let size = 0
    const target = writer
      ? new StreamTarget(new WritableStream({
          async write(chunk) {
            signal.throwIfAborted()
            await writer.write(chunk)
            size = Math.max(size, chunk.position + chunk.data.byteLength)
          },
        }), { chunked: true, chunkSize: 1024 * 1024 })
      : new BufferTarget()
    const output = new Output({ target, format: new Mp4OutputFormat({ fastStart: writer ? false : 'in-memory' }) })
    const job = await Conversion.init({ input, output, tracks: 'all', copy: { mode: 'forced' }, showWarnings: false })
    signal.throwIfAborted()
    if (readError) throw readError
    if (!job.isValid || job.discardedTracks.length || !job.utilizedTracks.some(t => t.isVideoTrack())
      || (tracks.length === 2 && !job.utilizedTracks.some(t => t.isAudioTrack()))) {
      throw new Error('MP4 would lose a media track. Try the original file.')
    }
    const cancel = () => { void job.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await job.execute()
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    signal.throwIfAborted()
    if (readError) throw readError
    if (!complete()) throw new Error('The export did not include every media segment.')
    if (writer) {
      if (!size) throw new Error('Empty MP4 output.')
      options.onOutput?.(size)
    }
    if (target instanceof BufferTarget) {
      if (!target.buffer?.byteLength) throw new Error('Empty MP4 output.')
      return { blob: new Blob([target.buffer], { type: 'video/mp4' }), extension: '.mp4' as const }
    }
  } catch (error) {
    signal.throwIfAborted()
    throw readError ?? error
  } finally {
    input.dispose()
  }
}

export async function exportTeraboxMp4(options: ExportOptions) {
  const { source, duration, writer, progress, onStage } = options
  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  try {
    onStage('playlist')
    const video = await teraboxPlaylist(source, signal, duration, true)
    if (!writer && !video.initUrl && !video.audioUrl) {
      return await downloadTeraboxMp4(source, signal, progress, onStage, duration, video)
    }
    const tracks = await getTracks(video, signal)
    const result = await packageTracks(tracks, options, signal)
    signal.throwIfAborted()
    await writer?.close()
    return result
  } catch (error) {
    await writer?.abort().catch(() => {})
    throw error
  } finally {
    controller.abort()
  }
}
