<script setup lang="ts">
import type Hls from 'hls.js'
import BrandIcon from '~/components/ui/BrandIcon.vue'
import Button from '~/components/ui/Button.vue'
import UrlOmnibar from '~/components/ui/UrlOmnibar.vue'
import { downloadTeraboxHls, teraboxMediaUrl } from '~/utils/teraboxHls'

interface TeraboxFile {
  filename: string
  size: number
  isVideo: boolean
  streamUrl?: string
  downloadUrl?: string
  playbackUrl?: string
}

const { locale, t } = useI18n()
const pendingTeraboxShare = usePendingTeraboxShare()
const isIndonesian = computed(() => locale.value === 'id')
const text = (english: string, indonesian: string) => isIndonesian.value ? indonesian : english
const inputUrl = ref('')
const files = ref<TeraboxFile[]>([])
const activeFile = ref<TeraboxFile | null>(null)
const video = ref<HTMLVideoElement | null>(null)
const isResolving = ref(false)
const isDownloading = ref(false)
const downloadProgress = ref<{ done: number; total: number } | null>(null)
const error = ref('')
const playbackError = ref('')
const downloadError = ref('')
let resolveRequest: AbortController | undefined
let downloadRequest: AbortController | undefined
let player: Hls | undefined
let playbackVersion = 0

useHead({ title: 'TeraBox Player & Downloader | rj-terabox' })

function stopPlayback() {
  playbackVersion++
  player?.destroy()
  player = undefined
  if (video.value?.hasAttribute('src')) {
    video.value.pause()
    video.value.removeAttribute('src')
    video.value.load()
  }
}

function canPlay(file: TeraboxFile) {
  return file.isVideo && !!(file.streamUrl || file.playbackUrl || file.downloadUrl)
}

function formatSize(bytes: number) {
  if (!(bytes > 0)) return text('Unknown size', 'Ukuran tidak diketahui')
  const megabytes = bytes / (1024 * 1024)
  return megabytes < 1024 ? `${megabytes.toFixed(2)} MB` : `${(megabytes / 1024).toFixed(2)} GB`
}

async function selectFile(file: TeraboxFile) {
  stopPlayback()
  playbackError.value = ''
  activeFile.value = file
  if (!canPlay(file)) return

  const version = playbackVersion
  await nextTick()
  const element = video.value
  if (!element || version !== playbackVersion) return

  try {
    const directVideo = file.playbackUrl ?? file.downloadUrl
    if (file.streamUrl) {
      const path = teraboxMediaUrl(file.streamUrl)
      const { default: HlsPlayer } = await import('hls.js')
      if (version !== playbackVersion) return

      if (HlsPlayer.isSupported()) {
        const instance = new HlsPlayer({ maxBufferLength: 30 })
        player = instance
        instance.on(HlsPlayer.Events.MANIFEST_PARSED, () => {
          if (version === playbackVersion) void element.play().catch(() => {})
        })
        instance.on(HlsPlayer.Events.ERROR, (_, data) => {
          if (!data.fatal || version !== playbackVersion) return
          stopPlayback()
          playbackError.value = text('Could not play this video.', 'Video tidak dapat diputar.')
        })
        instance.loadSource(path)
        instance.attachMedia(element)
        return
      }

      if (element.canPlayType('application/vnd.apple.mpegurl')) {
        element.src = path
      } else if (directVideo) {
        element.src = teraboxMediaUrl(directVideo)
      } else {
        throw new Error('Unsupported HLS playback')
      }
    } else if (directVideo) {
      element.src = teraboxMediaUrl(directVideo)
    }
    void element.play().catch(() => {})
  } catch {
    if (version === playbackVersion) {
      playbackError.value = text('Could not play this video.', 'Video tidak dapat diputar.')
    }
  }
}

function clearResults() {
  resolveRequest?.abort()
  downloadRequest?.abort()
  stopPlayback()
  files.value = []
  activeFile.value = null
  error.value = ''
  playbackError.value = ''
  downloadError.value = ''
}

async function resolveShare(url: string) {
  clearResults()
  const request = new AbortController()
  resolveRequest = request
  isResolving.value = true

  try {
    const result = await $fetch<{ files: TeraboxFile[] }>('/api/terabox/resolve', {
      method: 'POST',
      body: { url },
      signal: request.signal,
    })
    if (request.signal.aborted) return
    files.value = result.files
    const first = result.files.find(canPlay) ?? result.files[0]
    if (first) {
      void selectFile(first)
    } else {
      error.value = text('No downloadable files were found.', 'Tidak ada berkas yang dapat diunduh.')
    }
  } catch (cause) {
    if (request.signal.aborted) return
    const failure = cause as { data?: { statusMessage?: string }; statusMessage?: string }
    error.value = failure?.data?.statusMessage || failure?.statusMessage
      || text('Could not open this TeraBox link.', 'Tautan TeraBox tidak dapat dibuka.')
  } finally {
    if (resolveRequest === request) isResolving.value = false
  }
}

function saveBlob(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 1_000)
}

async function downloadFile(file: TeraboxFile, useDirect = false) {
  downloadError.value = ''
  if (useDirect || !file.streamUrl) {
    if (!file.downloadUrl) return
    try {
      const link = document.createElement('a')
      link.href = teraboxMediaUrl(file.downloadUrl)
      link.download = file.filename
      link.click()
    } catch {
      downloadError.value = text('The download link is invalid.', 'Tautan unduhan tidak valid.')
    }
    return
  }

  if (isDownloading.value) return
  const request = new AbortController()
  downloadRequest = request
  isDownloading.value = true

  try {
    const blob = await downloadTeraboxHls(file.streamUrl, request.signal, (done, total) => {
      if (!request.signal.aborted) downloadProgress.value = { done, total }
    })
    if (!request.signal.aborted) saveBlob(blob, file.filename.replace(/\.[^.]+$/, '') + '.ts')
  } catch (cause) {
    if (!request.signal.aborted) {
      downloadError.value = cause instanceof Error ? cause.message
        : text('The download failed.', 'Unduhan gagal.')
    }
  } finally {
    request.abort()
    if (downloadRequest === request) {
      isDownloading.value = false
      downloadProgress.value = null
    }
  }
}

onMounted(() => {
  const share = pendingTeraboxShare.value
  if (!share) return
  pendingTeraboxShare.value = ''
  inputUrl.value = share
  void resolveShare(share)
})
onBeforeUnmount(clearResults)
</script>

<template>
  <div class="space-y-6 pb-12 w-full">
    <nav class="flex items-center gap-2 text-xs font-mono text-[var(--text-tertiary)]" aria-label="Breadcrumb">
      <NuxtLink to="/" class="hover:text-[var(--text-primary)] transition-colors">{{ text('Dashboard', 'Dasbor') }}</NuxtLink>
      <span aria-hidden="true">/</span>
      <span>{{ text('Downloader', 'Pengunduh') }}</span>
      <span aria-hidden="true">/</span>
      <span class="text-[var(--text-primary)]" aria-current="page">TeraBox</span>
    </nav>

    <header class="flex items-center gap-3">
      <BrandIcon name="terabox" :size="28" />
      <div>
        <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)]">
          {{ t.tools.terabox.title }}
        </h1>
        <p class="text-xs sm:text-sm text-[var(--text-secondary)]">{{ t.tools.terabox.description }}</p>
      </div>
    </header>

    <UrlOmnibar
      id="terabox-share-url"
      v-model="inputUrl"
      type="url"
      :input-label="text('TeraBox share link', 'Tautan berbagi TeraBox')"
      :placeholder="text('Paste a TeraBox share link', 'Tempel tautan berbagi TeraBox')"
      :submit-text="text('Open link', 'Buka tautan')"
      :loading="isResolving"
      :remember-history="false"
      auto-submit-on-paste
      @submit="resolveShare"
      @clear="clearResults"
    />

    <p v-if="error" role="alert" class="text-sm text-[var(--error)]">{{ error }}</p>

    <section v-if="activeFile" aria-label="TeraBox media" class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <h2 class="break-words text-sm font-semibold text-[var(--text-primary)]">{{ activeFile.filename }}</h2>
          <p class="text-xs text-[var(--text-secondary)]">{{ formatSize(activeFile.size) }}</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button
            v-if="activeFile.streamUrl || activeFile.downloadUrl"
            id="terabox-file-download"
            :disabled="isDownloading"
            @click="downloadFile(activeFile)"
          >
            {{ text('Download', 'Unduh') }}
          </Button>
          <Button
            v-if="activeFile.streamUrl && activeFile.downloadUrl"
            id="terabox-file-direct-download"
            variant="outline"
            @click="downloadFile(activeFile, true)"
          >
            {{ text('Direct download', 'Unduh langsung') }}
          </Button>
        </div>
      </div>

      <video
        v-if="canPlay(activeFile)"
        ref="video"
        controls
        playsinline
        muted
        class="aspect-video w-full rounded-[14px] bg-black"
        :aria-label="activeFile.filename"
        @error="video?.error && (playbackError = text('Could not play this video.', 'Video tidak dapat diputar.'))"
      />
      <p v-if="playbackError" role="alert" class="text-sm text-[var(--error)]">{{ playbackError }}</p>

      <div v-if="isDownloading" class="space-y-2">
        <div class="flex items-center justify-between gap-3">
          <p role="status" class="text-sm text-[var(--text-secondary)]">
            {{ downloadProgress
              ? text('Downloading segments', 'Mengunduh segmen') + ` (${downloadProgress.done}/${downloadProgress.total})`
              : text('Loading playlist…', 'Memuat daftar putar…') }}
          </p>
          <Button id="terabox-cancel-download" size="sm" variant="ghost" @click="downloadRequest?.abort()">
            {{ text('Cancel', 'Batalkan') }}
          </Button>
        </div>
        <progress
          v-if="downloadProgress"
          class="block h-2 w-full accent-[var(--primary)]"
          :value="downloadProgress.done"
          :max="downloadProgress.total"
          :aria-label="text('Download progress', 'Progres unduhan')"
        />
      </div>
      <p v-if="downloadError" role="alert" class="text-sm text-[var(--error)]">{{ downloadError }}</p>

      <div v-if="files.length > 1" class="space-y-2">
        <h2 class="text-sm font-semibold text-[var(--text-primary)]">
          {{ text('Files in this share', 'Berkas di tautan ini') }}
        </h2>
        <ul class="divide-y divide-[var(--border-subtle)]">
          <li v-for="(file, index) in files" :key="index" class="flex items-center gap-2 py-2">
            <Button
              :id="`terabox-file-${index + 1}`"
              :variant="file === activeFile ? 'secondary' : 'ghost'"
              :disabled="file === activeFile"
              :aria-current="file === activeFile ? 'true' : undefined"
              class="flex min-w-0 justify-start text-left"
              @click="selectFile(file)"
            >
              <span class="truncate">{{ file.filename }}</span>
            </Button>
            <span class="ml-auto shrink-0 text-xs text-[var(--text-tertiary)]">{{ formatSize(file.size) }}</span>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>
