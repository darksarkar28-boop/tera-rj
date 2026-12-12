import type Hls from 'hls.js'
import type { RenewTeraboxFile, TeraboxFile } from '~/types/terabox'
import { teraboxMediaUrl, teraboxPlaylist } from '~/utils/teraboxHls'
import { isShorterThanSource, RENEW_AFTER_MS, renewedStream, streamOptions } from '~/utils/teraboxPlayback'

function originalDuration(url: string, signal: AbortSignal) {
  return new Promise<number>(resolve => {
    const probe = document.createElement('video')
    function finish() {
      signal.removeEventListener('abort', finish)
      probe.onloadedmetadata = probe.onerror = null
      resolve(probe.duration)
      probe.removeAttribute('src')
      probe.load()
    }
    signal.addEventListener('abort', finish, { once: true })
    probe.preload = 'metadata'
    probe.onloadedmetadata = probe.onerror = finish
    probe.src = teraboxMediaUrl(url)
  })
}

export function useTeraboxPlayer(renew: RenewTeraboxFile) {
  const video = ref<HTMLVideoElement | null>(null)
  const activeFile = ref<TeraboxFile | null>(null)
  const activeStreamUrl = ref('')
  const playbackError = ref(false)
  const previewOnly = ref(false)
  const unconfirmedClip = ref(false)
  const checking = ref(false)
  const renewing = ref(false)
  const failed = new Set<string>()
  let player: Hls | undefined
  let playback: AbortController | undefined
  let lastRenewal = 0
  let previewSource: string | undefined

  function stopPlayback() {
    playback?.abort()
    player?.destroy()
    player = undefined
    checking.value = renewing.value = false
    const element = video.value
    if (element?.hasAttribute('src')) {
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }

  function canPlay(file: TeraboxFile) {
    return file.isVideo && Boolean(file.streamUrl || file.playbackUrl)
  }

  async function play(file: TeraboxFile, stream: string, resumeTime = 0, autoPlay = true, preview = false) {
    stopPlayback()
    playbackError.value = false
    unconfirmedClip.value = false
    previewOnly.value = preview
    activeStreamUrl.value = stream
    if (!canPlay(file)) return
    checking.value = true
    playback = new AbortController()
    const { signal } = playback
    await nextTick()
    const element = video.value
    if (!element || signal.aborted) return

    function fallback() {
      if (signal.aborted || !element) return
      failed.add(stream)
      const next = streamOptions(file).find(url => !failed.has(url))
      if (next !== undefined) {
        void play(file, next, element.currentTime || resumeTime, element.readyState ? !element.paused : autoPlay)
      } else if (!preview && previewSource !== undefined) {
        void play(file, previewSource, 0, autoPlay, true)
      } else {
        stopPlayback()
        playbackError.value = true
      }
    }

    async function refresh(fatal = false) {
      if (signal.aborted || !element || renewing.value || element.ended) return
      const now = Date.now()
      const age = now - (file.resolvedAt ?? now)
      if (now - lastRenewal < 30_000 || age < (fatal ? 60_000 : RENEW_AFTER_MS)) {
        if (fatal) fallback()
        return
      }
      renewing.value = true
      lastRenewal = now
      try {
        const fresh = await renew(file, signal)
        if (signal.aborted) return
        if (!canPlay(fresh)) throw new Error('Video unavailable')
        const next = renewedStream(file, stream, fresh) ?? streamOptions(fresh)[0]
        const position = element.currentTime || resumeTime
        const shouldPlay = element.readyState ? !element.paused : autoPlay
        failed.clear()
        previewSource = undefined
        activeFile.value = fresh
        void play(fresh, next, position, shouldPlay)
      } catch {
        if (signal.aborted) return
        renewing.value = false
        if (fatal) fallback()
      }
    }

    const onPlayback = () => {
      if (!element.paused && !preview && !checking.value) void refresh()
    }
    element.addEventListener('timeupdate', onPlayback, { signal })
    element.addEventListener('play', onPlayback, { signal })

    async function onMetadata() {
      if (!element || signal.aborted) return
      const duration = element.duration
      if (!preview) {
        const flagged = file.preview && Boolean(stream || !file.streamUrl)
        const shorter = isShorterThanSource(duration, file.duration)
        if (shorter || flagged) {
          if (!stream) file.downloadUrl = undefined
          previewSource ??= stream
          failed.add(stream)
          const next = streamOptions(file).find(url => !failed.has(url))
          if (next !== undefined) return void play(file, next, resumeTime, autoPlay)
          previewOnly.value = true
        } else if (!file.duration && Math.abs(duration - 30) <= 1) {
          // Confirm against another source before switching.
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)])
          for (const url of streamOptions(file).reverse()) {
            if (url === stream || failed.has(url) || timeout.aborted) continue
            try {
              const otherDuration = url
                ? (await teraboxPlaylist(url, timeout)).duration
                : await originalDuration(file.playbackUrl!, timeout)
              if (signal.aborted) return
              if (otherDuration && Number.isFinite(otherDuration) && isShorterThanSource(duration, otherDuration)) {
                file.duration = otherDuration
                failed.add(stream)
                previewSource = stream
                if (!stream) file.downloadUrl = undefined
                return void play(file, url, resumeTime, autoPlay)
              }
            } catch {
              // Keep a playable short video.
            }
          }
          if (!signal.aborted) unconfirmedClip.value = true
        }
      }
      if (signal.aborted) return
      checking.value = false
      if (!previewOnly.value && resumeTime > 0 && Number.isFinite(resumeTime)) element.currentTime = resumeTime
      if (autoPlay) void element.play().catch(() => {})
    }
    element.addEventListener('loadedmetadata', onMetadata, { once: true, signal })

    const onFailure = () => { void refresh(true) }
    try {
      if (stream) {
        const path = teraboxMediaUrl(stream)
        if (element.canPlayType('application/vnd.apple.mpegurl')) {
          element.addEventListener('error', onFailure, { once: true, signal })
          element.src = path
          return
        }
        const { default: HlsPlayer } = await import('hls.js')
        if (signal.aborted) return
        if (!HlsPlayer.isSupported()) return fallback()
        const instance = new HlsPlayer({ maxBufferLength: 30 })
        player = instance
        instance.on(HlsPlayer.Events.ERROR, (_, data) => {
          if (data.fatal) onFailure()
        })
        instance.loadSource(path)
        instance.attachMedia(element)
      } else if (file.playbackUrl) {
        element.addEventListener('error', onFailure, { once: true, signal })
        element.src = teraboxMediaUrl(file.playbackUrl)
      }
    } catch {
      fallback()
    }
  }

  function selectFile(file: TeraboxFile) {
    failed.clear()
    lastRenewal = 0
    previewSource = undefined
    activeFile.value = file
    void play(file, streamOptions(file)[0] ?? '')
  }

  function onQualityChange() {
    const file = activeFile.value
    if (!file) return
    failed.clear()
    previewSource = undefined
    void play(file, activeStreamUrl.value, video.value?.currentTime, !video.value?.paused)
  }

  function resetPlayer() {
    stopPlayback()
    activeFile.value = null
    activeStreamUrl.value = ''
    playbackError.value = previewOnly.value = unconfirmedClip.value = false
    failed.clear()
  }

  return {
    video, activeFile, activeStreamUrl, playbackError, canPlay, selectFile, onQualityChange,
    resetPlayer, previewOnly, unconfirmedClip, checking, renewing,
  }
}
