import type Hls from 'hls.js'
import type { TeraboxFile } from '~/types/terabox'
import { teraboxMediaUrl } from '~/utils/teraboxHls'

export function useTeraboxPlayer() {
  const video = ref<HTMLVideoElement | null>(null)
  const activeFile = ref<TeraboxFile | null>(null)
  const activeStreamUrl = ref('')
  const playbackError = ref(false)
  const failed = new Set<string>()
  let player: Hls | undefined
  let playback: AbortController | undefined

  function stopPlayback() {
    playback?.abort()
    player?.destroy()
    player = undefined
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

  function alternatives(file: TeraboxFile) {
    const order = ['720p', '480p', '360p', '1080p']
    const rank = (label: string) => order.includes(label) ? order.indexOf(label) : order.length
    const streams = [...(file.qualities ?? [])].sort((a, b) => rank(a.label) - rank(b.label))
    return [...streams.map(q => q.streamUrl), file.streamUrl].find(url => url && !failed.has(url)) ?? ''
  }

  async function play(file: TeraboxFile, stream: string, resumeTime = 0, autoPlay = true) {
    stopPlayback()
    playbackError.value = false
    activeStreamUrl.value = stream
    if (!canPlay(file)) return
    playback = new AbortController()
    const { signal } = playback
    await nextTick()
    const element = video.value
    if (!element || signal.aborted) return

    function fallback() {
      if (signal.aborted || !element) return
      if (stream) {
        failed.add(stream)
        const next = alternatives(file)
        if (next || file.playbackUrl) {
          const resume = element.currentTime || resumeTime
          const shouldPlay = element.readyState ? !element.paused : autoPlay
          void play(file, next, resume, shouldPlay)
          return
        }
      }
      stopPlayback()
      playbackError.value = true
    }

    element.addEventListener('loadedmetadata', () => {
      if (resumeTime > 0 && Number.isFinite(resumeTime)) element.currentTime = resumeTime
      if (autoPlay) void element.play().catch(() => {})
    }, { once: true, signal })

    try {
      if (stream) {
        const path = teraboxMediaUrl(stream)
        if (element.canPlayType('application/vnd.apple.mpegurl')) {
          element.addEventListener('error', fallback, { once: true, signal })
          element.src = path
          return
        }
        const { default: HlsPlayer } = await import('hls.js')
        if (signal.aborted) return
        if (!HlsPlayer.isSupported()) return fallback()
        const instance = new HlsPlayer({ maxBufferLength: 30 })
        player = instance
        instance.on(HlsPlayer.Events.ERROR, (_, data) => {
          if (data.fatal) fallback()
        })
        instance.loadSource(path)
        instance.attachMedia(element)
      } else if (file.playbackUrl) {
        element.addEventListener('error', fallback, { once: true, signal })
        element.src = teraboxMediaUrl(file.playbackUrl)
      }
    } catch {
      fallback()
    }
  }

  function selectFile(file: TeraboxFile) {
    failed.clear()
    activeFile.value = file
    void play(file, alternatives(file))
  }

  function onQualityChange() {
    const file = activeFile.value
    if (!file) return
    failed.clear()
    void play(file, activeStreamUrl.value, video.value?.currentTime, !video.value?.paused)
  }

  function resetPlayer() {
    stopPlayback()
    activeFile.value = null
    activeStreamUrl.value = ''
    playbackError.value = false
    failed.clear()
  }

  return { video, activeFile, activeStreamUrl, playbackError, canPlay, selectFile, onQualityChange, resetPlayer }
}
