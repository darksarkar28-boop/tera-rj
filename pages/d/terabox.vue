<script setup lang="ts">
import type { RenewTeraboxFile, TeraboxFile } from '~/types/terabox'
import { Bookmark, BookmarkSolid, Copy, Download, HardDrive, Play, ShareAndroid } from '@iconoir/vue'
import BrandIcon from '~/components/ui/BrandIcon.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Input from '~/components/ui/Input.vue'
import UrlOmnibar from '~/components/ui/UrlOmnibar.vue'
import { useClipboard } from '~/composables/useClipboard'
import { parseTeraboxShare, TERABOX_CODE } from '~/utils/teraboxShare'
import { teraboxMediaUrl } from '~/utils/teraboxHls'
import { matchingPublicVideo, matchingVideo, qualityLabel } from '~/utils/teraboxPlayback'

const { locale, t } = useI18n()
const { copy } = useClipboard()
const pendingTeraboxShare = usePendingTeraboxShare()
const text = (english: string, indonesian: string) => locale.value === 'id' ? indonesian : english
const {
  video, activeFile, activeStreamUrl, playbackError, canPlay, selectFile, onQualityChange, resetPlayer,
  previewOnly, unconfirmedClip, checking, renewing, needsPlay, mediaInfo,
} = useTeraboxPlayer(renewFile, findPublicVideo)
const { history, recordHistory, toggleBookmark, clearHistory } = useTeraboxHistory()
const {
  isDownloading, downloadStage, downloadProgress, downloadError, usedTsFallback, downloadName, downloadedBytes, savedExport,
  cancelDownload, downloadFile, downloadZip, canSaveToDisk, writingToDisk, paused, interrupted, togglePause,
} = useTeraboxDownloads(renewFile)

const canShare = ref(false)
const showDiskOptions = ref(false)
const inputUrl = ref('')
const passcode = ref('')
const showPasscode = ref(false)
const files = ref<TeraboxFile[]>([])
const isResolving = ref(false)
const error = ref('')
const searchQuery = ref('')
const sortBy = ref<'name' | 'size'>('name')
const selectedIndices = ref<number[]>([])
let resolveRequest: AbortController | undefined
let refreshShare: ((signal: AbortSignal, officialOnly: boolean) => Promise<TeraboxFile[]>) | undefined

async function findPublicVideo(previous: TeraboxFile, signal: AbortSignal) {
  const refresh = refreshShare
  if (!refresh || (previous.source !== 'hnn-worker' && previous.source !== 'apisku')) return
  const result = await refresh(signal, true)
  signal.throwIfAborted()
  if (refresh !== refreshShare || !matchingVideo(previous, files.value)) return
  return matchingPublicVideo(previous, result)
}

async function renewFile(previous: TeraboxFile, signal: AbortSignal): ReturnType<RenewTeraboxFile> {
  const refresh = refreshShare
  if (!refresh) throw new Error('Reopen this share.')
  const results = await refresh(signal, previous.source === 'public-page')
  signal.throwIfAborted()
  const fresh = matchingVideo(previous, results)
  const current = matchingVideo(previous, files.value)
  if (refresh !== refreshShare || !fresh || !current) throw new Error('The file changed. Reopen this share.')
  fresh.duration = Math.max(previous.duration ?? 0, fresh.duration ?? 0) || undefined
  files.value[files.value.indexOf(current)] = fresh
  return fresh
}

useHead({ title: 'TeraBox Player & Downloader | rj-terabox' })

const isCurrentBookmarked = computed(() => history.value.some(item => item.url === inputUrl.value && item.bookmarked))
const originals = computed(() => files.value.filter(file => file.downloadUrl))
const selected = computed(() => files.value.filter((file, i) => file.downloadUrl && selectedIndices.value.includes(i)))
const filteredFiles = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  const mapped = files.value.map((file, index) => ({ file, index }))
  const filtered = query
    ? mapped.filter(({ file }) => file.filename.toLowerCase().includes(query) || file.path?.toLowerCase().includes(query))
    : mapped
  return filtered.sort((a, b) => sortBy.value === 'size'
    ? b.file.size - a.file.size
    : a.file.filename.localeCompare(b.file.filename))
})

async function shareLink() {
  const url = parseTeraboxShare(inputUrl.value)?.url
  if (!url) return
  try {
    await navigator.share({ title: activeFile.value?.filename, url })
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) await copy(url, 'TeraBox')
  }
}

function formatRuntime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const time = Math.floor(seconds)
  const pad = (n: number) => String(n).padStart(2, '0')
  const hours = Math.floor(time / 3600)
  return (hours ? hours + ':' : '') + pad(Math.floor(time / 60) % 60) + ':' + pad(time % 60)
}

function fileExtension(file: TeraboxFile) {
  return file.filename.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase()
}

function formatSize(bytes: number) {
  if (!(bytes > 0)) return text('Unknown size', 'Ukuran tidak diketahui')
  const power = Math.max(0, Math.min(Math.floor(Math.log2(bytes) / 10), 4))
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  return (bytes / 1024 ** power).toFixed(power ? 2 : 0) + ' ' + units[power]
}

function fileBadge(file: TeraboxFile) {
  return {
    video: 'Video', image: text('Image', 'Gambar'), audio: 'Audio',
    pdf: 'PDF', archive: text('Archive', 'Arsip'), file: text('File', 'Berkas'),
  }[file.category]
}

function clearResults() {
  refreshShare = undefined
  resolveRequest?.abort()
  resolveRequest = undefined
  isResolving.value = false
  cancelDownload()
  resetPlayer()
  showDiskOptions.value = false
  files.value = []
  selectedIndices.value = []
  searchQuery.value = ''
  error.value = ''
  passcode.value = ''
  showPasscode.value = false
}

function changeInput(value: string) {
  if (inputUrl.value !== value && (activeFile.value || isResolving.value || error.value || passcode.value)) {
    clearResults()
  }
  inputUrl.value = value
}

function toggleCode() {
  showPasscode.value = !showPasscode.value
  passcode.value = ''
}

async function resolveShare(url: string) {
  const share = parseTeraboxShare(url)
  const code = (url === inputUrl.value.trim() && showPasscode.value ? passcode.value.trim() : '') || share?.password
  clearResults()
  if (!share) {
    error.value = text('Enter a valid TeraBox share link.', 'Masukkan tautan berbagi TeraBox yang valid.')
    return
  }
  inputUrl.value = share.url
  if (code && !TERABOX_CODE.test(code)) {
    error.value = text('Use 1–16 letters or digits.', 'Gunakan 1–16 huruf atau angka.')
    showPasscode.value = true
    return
  }
  const request = new AbortController()
  resolveRequest = request
  isResolving.value = true
  try {
    const load = async (signal: AbortSignal, refresh = false, officialOnly = false) => {
      if (code && officialOnly) return []
      const result = await $fetch<{ files: TeraboxFile[] }>('/api/terabox/resolve', {
        method: 'POST',
        body: { url: share.url, password: code || undefined, refresh, officialOnly },
        signal,
      })
      const resolvedAt = Date.now()
      return result.files.map(file => ({ ...file, resolvedAt }))
    }
    const result = await load(request.signal)
    if (request.signal.aborted) return
    refreshShare = (signal, officialOnly) => load(signal, true, officialOnly)
    files.value = result
    const first = files.value.find(canPlay) ?? files.value[0]
    if (first) {
      recordHistory(share.url, first.filename)
      selectFile(first)
    } else {
      error.value = text('No downloadable files were found.', 'Tidak ada berkas yang dapat diunduh.')
    }
  } catch (cause) {
    if (request.signal.aborted) return
    const failure = cause as { statusCode?: number; data?: { statusMessage?: string; data?: { needsPassword?: boolean } } }
    if (failure.statusCode === 401 || failure.data?.data?.needsPassword) {
      showPasscode.value = true
      error.value = code
        ? text('Incorrect extraction code. Try again.', 'Kode ekstraksi salah. Coba lagi.')
        : text('Enter the extraction code to open this share.', 'Masukkan kode ekstraksi untuk membuka tautan ini.')
      await nextTick()
      if (!request.signal.aborted) document.getElementById('terabox-passcode')?.focus()
    } else {
      error.value = failure.data?.statusMessage || text('Could not open this TeraBox link.', 'Tautan TeraBox tidak dapat dibuka.')
    }
  } finally {
    if (resolveRequest === request) {
      resolveRequest = undefined
      isResolving.value = false
    }
  }
}

function openLink(url: string) {
  clearResults()
  inputUrl.value = url
  void resolveShare(url)
}

function downloadStageText(): string {
  if (downloadStage.value === 'zip') {
    return downloadProgress.value
      ? `${text('Packaging ZIP', 'Mengemas ZIP')} (${downloadProgress.value.done}/${downloadProgress.value.total})`
      : text('Packaging ZIP...', 'Mengemas ZIP...')
  }
  if (downloadStage.value === 'packaging') {
    return text('Packaging MP4...', 'Mengemas MP4...')
  }
  if (downloadStage.value === 'segments' && downloadProgress.value) {
    return `${text('Downloading segments', 'Mengunduh segmen')} (${downloadProgress.value.done}/${downloadProgress.value.total})`
  }
  return text('Fetching playlist...', 'Memuat daftar putar...')
}

onMounted(() => {
  canShare.value = typeof navigator.share === 'function'
  const share = pendingTeraboxShare.value
  pendingTeraboxShare.value = ''
  if (share) openLink(share)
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

    <div class="space-y-2">
      <UrlOmnibar
        id="terabox-share-url"
        :model-value="inputUrl"
        @update:model-value="changeInput"
        type="url"
        :input-label="text('TeraBox share link', 'Tautan berbagi TeraBox')"
        :placeholder="text('Paste a TeraBox share link', 'Tempel tautan berbagi TeraBox')"
        :submit-text="text('Play & Download', 'Putar & Unduh')"
        :submit-icon="Play"
        :loading="isResolving"
        :remember-history="false"
        auto-submit-on-paste
        @submit="resolveShare"
      />
      <div class="flex flex-wrap items-center gap-2">
        <Button
          id="terabox-code-toggle"
          variant="ghost"
          size="sm"
          :disabled="isResolving"
          :aria-expanded="showPasscode"
          @click="toggleCode"
        >
          {{ showPasscode ? text('Hide extraction code', 'Sembunyikan kode ekstraksi') : text('Enter extraction code', 'Masukkan kode ekstraksi') }}
        </Button>
        <p v-if="isResolving" role="status" class="text-xs text-[var(--text-secondary)]">
          {{ text('Looking for available files and streams…', 'Mencari berkas dan streaming yang tersedia…') }}
        </p>
      </div>
      <form v-if="showPasscode" class="flex items-center gap-2" @submit.prevent="resolveShare(inputUrl)">
        <Input
          id="terabox-passcode"
          v-model="passcode"
          type="password"
          maxlength="16"
          autocomplete="off"
          class="max-w-64"
          :aria-label="text('Extraction code', 'Kode ekstraksi')"
          :placeholder="text('Extraction code', 'Kode ekstraksi')"
        />
        <Button id="terabox-unlock" type="submit" :disabled="isResolving || !inputUrl.trim() || !passcode.trim()">
          {{ text('Unlock', 'Buka kunci') }}
        </Button>
      </form>
      <p v-if="error" role="alert" class="text-sm text-[var(--error)]">{{ error }}</p>
    </div>

    <section v-if="activeFile" :aria-label="text('TeraBox media', 'Media TeraBox')" class="space-y-4 min-w-0">
      <div v-if="canPlay(activeFile)" class="relative overflow-hidden rounded-[14px] bg-black">
        <video
          ref="video"
          controls
          playsinline
          muted
          class="block aspect-video max-h-[60vh] w-full"
          :aria-label="activeFile.filename"
          :poster="activeFile.thumbnail ? teraboxMediaUrl(activeFile.thumbnail) : undefined"
        />
        <Button
          v-if="needsPlay && !checking"
          id="terabox-play"
          class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          @click="video?.play()"
        >
          <Play class="size-4" aria-hidden="true" />
          {{ text('Click to play', 'Ketuk untuk memutar') }}
        </Button>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <h2 class="break-all text-base font-semibold text-[var(--text-primary)]">{{ activeFile.filename }}</h2>
          <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
            <Badge size="sm" variant="outline">{{ fileExtension(activeFile) || fileBadge(activeFile) }}</Badge>
            <span>{{ activeFile.source === 'public-copy' ? text('Hosted copy', 'Salinan lokal') : text('Original', 'Asli') }} · {{ formatSize(activeFile.size) }}</span>
            <span v-if="mediaInfo.width" id="terabox-resolution" class="tabular-nums">
              {{ mediaInfo.width }} × {{ mediaInfo.height }}
            </span>
            <span v-if="formatRuntime(mediaInfo.duration || activeFile.duration || 0)" id="terabox-runtime" class="font-mono tabular-nums">
              {{ formatRuntime(mediaInfo.duration || activeFile.duration || 0) }}
            </span>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select
            v-if="activeFile.qualities?.length || (activeFile.streamUrl && activeFile.playbackUrl)"
            id="terabox-quality-select"
            v-model="activeStreamUrl"
            :aria-label="text('Video quality', 'Kualitas video')"
            class="h-10 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] px-3 text-sm text-[var(--text-primary)]"
            @change="onQualityChange"
          >
            <option v-for="q in activeFile.qualities" :key="q.label" :value="q.streamUrl">{{ q.label }}</option>
            <option v-if="activeFile.streamUrl && !qualityLabel(activeFile, activeFile.streamUrl)" :value="activeFile.streamUrl">
              {{ text('Stream', 'Streaming') }}
            </option>
            <option v-if="activeFile.playbackUrl" value="">{{ text('Original', 'Asli') }}</option>
          </select>
          <Button
            v-if="!previewOnly && (activeStreamUrl || activeFile.downloadUrl)"
            id="terabox-file-download"
            :disabled="isDownloading || checking || renewing || (playbackError && !!activeStreamUrl)"
            @click="downloadFile(activeFile, activeStreamUrl, false, video?.duration)"
          >
            <Download class="size-4" aria-hidden="true" />
            {{ unconfirmedClip ? text('Save clip', 'Simpan klip') : activeStreamUrl || activeFile.source === 'public-copy' ? text('Download MP4', 'Unduh MP4') : text('Original file', 'Berkas asli') }}
            {{ activeStreamUrl ? qualityLabel(activeFile, activeStreamUrl) : '' }}
          </Button>
          <Button
            v-if="activeStreamUrl && activeFile.downloadUrl"
            id="terabox-file-direct-download"
            variant="outline"
            :disabled="isDownloading"
            @click="downloadFile(activeFile)"
          >
            {{ text('Original file', 'Berkas asli') }}
          </Button>
          <Button
            v-if="canSaveToDisk && activeStreamUrl && !previewOnly && !unconfirmedClip"
            id="terabox-disk-options"
            variant="outline"
            :aria-expanded="showDiskOptions"
            :disabled="isDownloading || checking || renewing || playbackError"
            @click="showDiskOptions = !showDiskOptions"
          >
            <HardDrive class="size-4" aria-hidden="true" />
            {{ text('Large files', 'Berkas besar') }}
          </Button>
          <Button
            v-if="canShare"
            id="terabox-share"
            size="sm"
            variant="ghost"
            @click="shareLink"
          >
            <ShareAndroid class="size-4" aria-hidden="true" />
            {{ text('Share', 'Bagikan') }}
          </Button>
          <Button
            id="terabox-share-copy"
            variant="ghost"
            size="sm"
            :title="text('Copy link without extraction code', 'Salin tautan tanpa kode ekstraksi')"
            @click="copy(inputUrl, 'TeraBox')"
          >
            <Copy class="size-4" aria-hidden="true" />
            {{ text('Copy link', 'Salin tautan') }}
          </Button>
          <Button
            id="terabox-bookmark"
            :variant="isCurrentBookmarked ? 'secondary' : 'ghost'"
            size="sm"
            :aria-pressed="isCurrentBookmarked"
            @click="toggleBookmark(inputUrl, activeFile.filename)"
          >
            <component :is="isCurrentBookmarked ? BookmarkSolid : Bookmark" class="size-4" aria-hidden="true" />
            {{ isCurrentBookmarked ? text('Bookmarked', 'Tersimpan') : text('Bookmark', 'Simpan') }}
          </Button>
        </div>
      </div>

      <div
        v-if="showDiskOptions && canSaveToDisk && activeStreamUrl && !previewOnly && !unconfirmedClip"
        class="flex flex-wrap items-center gap-2"
      >
        <Button
          id="terabox-save-mp4"
          size="sm"
          :disabled="isDownloading || checking || renewing || playbackError"
          @click="downloadFile(activeFile, activeStreamUrl, 'mp4', video?.duration)"
        >
          {{ text('Save MP4 to disk', 'Simpan MP4 ke disk') }}
        </Button>
        <Button
          id="terabox-save-stream"
          size="sm"
          variant="outline"
          :disabled="isDownloading || checking || renewing || playbackError"
          @click="downloadFile(activeFile, activeStreamUrl, 'ts', video?.duration)"
        >
          {{ text('Save TS to disk', 'Simpan TS ke disk') }}
        </Button>
        <span class="text-xs text-[var(--text-secondary)]">
          {{ text('Keep this tab open to pause or resume.', 'Biarkan tab ini terbuka untuk menjeda atau melanjutkan.') }}
        </span>
      </div>

      <p v-if="renewing || checking" role="status" class="text-sm text-[var(--text-secondary)]">
        {{ renewing ? text('Refreshing playback…', 'Memperbarui pemutaran…') : text('Checking video duration…', 'Memeriksa durasi video…') }}
      </p>
      <div v-else-if="previewOnly || unconfirmedClip || (!canPlay(activeFile) && !activeFile.downloadUrl)" class="space-y-2 text-sm text-[var(--text-secondary)]" role="status">
        <p v-if="previewOnly" id="terabox-preview-notice">
          {{ text('Preview only. Full playback is unavailable for this share.', 'Hanya pratinjau. Pemutaran lengkap tidak tersedia untuk tautan ini.') }}
        </p>
        <p v-else-if="unconfirmedClip" id="terabox-clip-notice">
          {{ text('This clip is about 30 seconds long. Check the original share to confirm the full duration.', 'Klip ini berdurasi sekitar 30 detik. Periksa tautan asli untuk memastikan durasi lengkap.') }}
        </p>
        <p v-else>{{ text('TeraBox listed this file without a playable or downloadable link.', 'TeraBox menampilkan berkas ini tanpa tautan putar atau unduhan.') }}</p>
        <a
          id="terabox-open-original"
          :href="inputUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="inline-block font-medium text-[var(--text-primary)] underline underline-offset-4"
        >
          {{ text('Open on TeraBox', 'Buka di TeraBox') }}
        </a>
      </div>
      <p v-else-if="activeStreamUrl" class="text-xs text-[var(--text-secondary)]">
        {{ text('MP4 uses the selected stream quality. Lower qualities usually make smaller files.', 'MP4 memakai kualitas streaming yang dipilih. Kualitas lebih rendah biasanya menghasilkan berkas lebih kecil.') }}
      </p>
      <img
        v-if="activeFile.category === 'image' && activeFile.previewUrl"
        :src="teraboxMediaUrl(activeFile.previewUrl)"
        :alt="activeFile.filename"
        loading="lazy"
        decoding="async"
        class="max-h-[520px] max-w-full rounded-[14px] border border-[var(--border-subtle)]"
      >
      <audio
        v-else-if="activeFile.category === 'audio' && activeFile.previewUrl"
        :src="teraboxMediaUrl(activeFile.previewUrl)"
        :aria-label="activeFile.filename"
        controls
        class="w-full"
      />
      <iframe
        v-else-if="activeFile.category === 'pdf' && activeFile.previewUrl"
        :src="teraboxMediaUrl(activeFile.previewUrl)"
        :title="activeFile.filename"
        referrerpolicy="no-referrer"
        class="h-[560px] w-full rounded-[14px] border border-[var(--border-subtle)]"
      />
      <p v-if="playbackError" role="alert" class="text-sm text-[var(--error)]">
        {{ text('Could not play this video. Try another quality or download the original.', 'Video tidak dapat diputar. Coba kualitas lain atau unduh berkas asli.') }}
      </p>
      <div v-if="isDownloading" class="space-y-2">
        <p v-if="downloadName" class="truncate text-xs font-medium text-[var(--text-primary)]">{{ downloadName }}</p>
        <p v-if="interrupted" role="alert" class="text-sm text-[var(--text-secondary)]">
          {{ text('Connection interrupted. Resume when online.', 'Koneksi terputus. Lanjutkan saat tersambung.') }}
        </p>
        <div class="flex flex-wrap items-center gap-3">
          <p role="status" class="text-sm text-[var(--text-secondary)]">{{ downloadStageText() }}</p>
          <span
            v-if="downloadProgress?.total && downloadStage !== 'packaging'"
            id="terabox-download-count"
            class="text-xs tabular-nums text-[var(--text-secondary)]"
          >
            {{ Math.floor(100 * downloadProgress.done / downloadProgress.total) }}%
            <template v-if="downloadedBytes"> · {{ formatSize(downloadedBytes) }}</template>
          </span>
          <Button v-if="writingToDisk" id="terabox-pause-download" size="sm" variant="outline" @click="togglePause">
            {{ paused ? text('Resume', 'Lanjutkan') : text('Pause', 'Jeda') }}
          </Button>
          <Button id="terabox-cancel-download" size="sm" variant="ghost" @click="cancelDownload">
            {{ text('Cancel', 'Batalkan') }}
          </Button>
        </div>
        <progress
          v-if="downloadProgress && downloadStage !== 'packaging'"
          class="block h-2 w-full accent-[var(--primary)]"
          :value="downloadProgress.done"
          :max="downloadProgress.total"
          :aria-label="text('Download progress', 'Progres unduhan')"
        />
      </div>
      <p v-if="savedExport" id="terabox-export-size" role="status" class="break-all text-sm text-[var(--text-secondary)]">
        {{ text('Export ready', 'Ekspor siap') }} · {{ savedExport.filename }} · {{ formatSize(savedExport.size) }}
      </p>
      <p v-if="downloadError" role="alert" class="text-sm text-[var(--error)]">{{ downloadError }}</p>
      <p v-if="usedTsFallback" role="status" class="text-sm text-[var(--text-secondary)]">
        {{ text('MP4 conversion was unavailable. Saved the original transport stream (.ts).', 'Konversi MP4 tidak tersedia. Stream asli disimpan sebagai .ts.') }}
      </p>

      <div v-if="files.length > 1" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 class="text-sm font-semibold text-[var(--text-primary)]">
            {{ text('Files in this share', 'Berkas di tautan ini') }} ({{ filteredFiles.length }}/{{ files.length }})
          </h2>
          <div class="flex flex-wrap items-center gap-2">
            <Input
              id="terabox-filter"
              v-model="searchQuery"
              size="sm"
              type="search"
              :placeholder="text('Filter files…', 'Cari berkas…')"
              :aria-label="text('Filter files', 'Cari berkas')"
              class="sm:max-w-48"
            />
            <select
              id="terabox-sort"
              v-model="sortBy"
              :aria-label="text('Sort files', 'Urutkan berkas')"
              class="h-8 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] px-2 text-xs text-[var(--text-primary)]"
            >
              <option value="name">{{ text('Name', 'Nama') }}</option>
              <option value="size">{{ text('Size', 'Ukuran') }}</option>
            </select>
            <Button
              v-if="selected.length"
              id="terabox-zip-selected"
              variant="secondary"
              size="sm"
              :disabled="isDownloading"
              @click="downloadZip(selected)"
            >
              {{ text('ZIP selected', 'ZIP terpilih') }} ({{ selected.length }})
            </Button>
            <Button
              v-if="originals.length"
              id="terabox-zip-all"
              size="sm"
              variant="outline"
              :disabled="isDownloading"
              @click="downloadZip(originals)"
            >
              {{ text('ZIP all originals', 'ZIP semua berkas asli') }} ({{ originals.length }})
            </Button>
          </div>
        </div>
        <p v-if="originals.length && originals.length < files.length" class="text-xs text-[var(--text-secondary)]">
          {{ text('ZIP includes files with an original download only. Download streamed videos separately.', 'ZIP hanya berisi berkas dengan tautan asli. Unduh video streaming secara terpisah.') }}
        </p>
        <p v-if="!filteredFiles.length" role="status" class="text-sm text-[var(--text-secondary)]">
          {{ text('No matching files.', 'Berkas tidak ditemukan.') }}
        </p>
        <ul class="divide-y divide-[var(--border-subtle)]">
          <li v-for="{ file, index } in filteredFiles" :key="index" class="flex items-center gap-2 py-2">
            <input
              :id="'terabox-select-' + index"
              v-model="selectedIndices"
              type="checkbox"
              :value="index"
              :disabled="!file.downloadUrl"
              :aria-label="text('Select ', 'Pilih ') + file.filename"
              class="size-4 shrink-0 accent-[var(--primary)]"
            >
            <Button
              :id="'terabox-file-' + (index + 1)"
              :variant="file === activeFile ? 'secondary' : 'ghost'"
              :aria-current="file === activeFile ? 'true' : undefined"
              class="min-w-0 flex-1 justify-start text-left"
              :title="file.path || file.filename"
              @click="selectFile(file)"
            >
              <Play v-if="canPlay(file)" class="size-4 shrink-0" aria-hidden="true" />
              <span class="min-w-0">
                <span class="block truncate">{{ file.filename }}</span>
                <span v-if="file.path && file.path !== '/' + file.filename" class="block truncate text-[10px] text-[var(--text-secondary)]">{{ file.path }}</span>
              </span>
            </Button>
            <Badge size="sm" variant="outline" class="hidden sm:inline-flex">{{ fileExtension(file) || fileBadge(file) }}</Badge>
            <span class="ml-auto shrink-0 text-xs text-[var(--text-secondary)]">{{ formatSize(file.size) }}</span>
            <Button
              v-if="file.downloadUrl && !file.preview"
              :id="'terabox-original-' + index"
              variant="ghost"
              size="icon"
              class="shrink-0"
              :aria-label="text('Download original ', 'Unduh berkas asli ') + file.filename"
              :title="text('Download original', 'Unduh berkas asli')"
              :disabled="isDownloading"
              @click="downloadFile(file)"
            >
              <Download class="size-4" aria-hidden="true" />
            </Button>
          </li>
        </ul>
      </div>
    </section>

    <section v-if="history.length" :aria-label="text('Recent TeraBox links', 'Tautan TeraBox terbaru')" class="space-y-2 border-t border-[var(--border-subtle)] pt-4">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-[var(--text-primary)]">
          {{ text('Recent & bookmarked links', 'Tautan terbaru & tersimpan') }}
        </h2>
        <Button id="terabox-clear-history" variant="ghost" size="sm" class="shrink-0" @click="clearHistory">
          {{ text('Clear recent', 'Hapus riwayat') }}
        </Button>
      </div>
      <ul class="space-y-1">
        <li v-for="(item, index) in history" :key="item.url" class="flex items-center justify-between gap-2 text-xs">
          <Button :id="'terabox-history-' + index" variant="ghost" size="sm" class="min-w-0" @click="openLink(item.url)">
            <Badge v-if="item.bookmarked" variant="outline" size="sm">{{ text('Saved', 'Tersimpan') }}</Badge>
            <span class="truncate">{{ item.title }}</span>
          </Button>
          <Button
            v-if="item.bookmarked"
            :id="'terabox-unpin-' + index"
            variant="ghost"
            size="sm"
            class="ml-auto shrink-0"
            @click="toggleBookmark(item.url)"
          >
            {{ text('Unpin', 'Lepas') }}
          </Button>
          <span class="shrink-0 text-xs text-[var(--text-secondary)]">{{ new Date(item.savedAt).toLocaleDateString() }}</span>
        </li>
      </ul>
    </section>
  </div>
</template>
