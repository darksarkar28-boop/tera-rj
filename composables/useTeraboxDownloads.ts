import type { RenewTeraboxFile, TeraboxFile } from '~/types/terabox'
import {
  MAX_DOWNLOAD_BYTES, readTeraboxDownload, saveTeraboxStream, teraboxMediaUrl, type HlsDownloadStage,
} from '~/utils/teraboxHls'
import { exportTeraboxMp4 } from '~/utils/teraboxMp4'
import { packageTeraboxZip, safeZipEntryPath } from '~/utils/teraboxZip'
import { RENEW_AFTER_MS, renewedStream } from '~/utils/teraboxPlayback'

type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>

function saveFile(source: string | Blob, filename: string) {
  const link = document.createElement('a')
  link.href = typeof source === 'string' ? teraboxMediaUrl(source) : URL.createObjectURL(source)
  link.download = filename
  link.click()
  if (typeof source !== 'string') window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000)
}

export function useTeraboxDownloads(renew: RenewTeraboxFile) {
  const isDownloading = ref(false)
  const downloadStage = ref<HlsDownloadStage | 'zip'>('playlist')
  const downloadProgress = ref<{ done: number; total: number } | null>(null)
  const downloadError = ref('')
  const downloadName = ref('')
  const downloadedBytes = ref(0)
  const savedExport = ref<{ filename: string; size: number } | null>(null)
  const usedTsFallback = ref(false)
  const canSaveToDisk = ref(false)
  const writingToDisk = ref(false)
  const paused = ref(false)
  const interrupted = ref(false)
  const resume = new Set<() => void>()
  onMounted(() => {
    canSaveToDisk.value = window.isSecureContext && 'showSaveFilePicker' in window
  })

  function togglePause() {
    paused.value = !paused.value
    if (!paused.value) {
      interrupted.value = false
      for (const finish of resume) finish()
    }
  }

  function resetDiskState() {
    writingToDisk.value = paused.value = interrupted.value = false
    resume.clear()
  }
  let request: AbortController | undefined

  function cancelDownload() {
    request?.abort()
    resetDiskState()
    request = undefined
    isDownloading.value = false
    downloadProgress.value = null
    downloadError.value = ''
    savedExport.value = null
    downloadedBytes.value = 0
    downloadName.value = ''
    usedTsFallback.value = false
  }

  async function runDownload(stage: 'playlist' | 'zip', task: (signal: AbortSignal) => Promise<void>) {
    if (isDownloading.value) return
    const controller = new AbortController()
    request = controller
    isDownloading.value = true
    downloadError.value = ''
    savedExport.value = null
    downloadedBytes.value = 0
    downloadName.value = ''
    usedTsFallback.value = false
    downloadStage.value = stage
    try {
      await task(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
        downloadError.value = error instanceof Error ? error.message : 'Download failed.'
      }
    } finally {
      if (request === controller) {
        resetDiskState()
        request = undefined
        isDownloading.value = false
        downloadProgress.value = null
      }
    }
  }

  function downloadFile(file: TeraboxFile, stream = '', diskFormat: false | 'mp4' | 'ts' = false, duration?: number) {
    return runDownload('playlist', async signal => {
      downloadName.value = file.filename
      let current = file
      let source = stream
      async function refresh() {
        const fresh = await renew(current, signal)
        const next = renewedStream(current, source, fresh)
        if (next === undefined || (next && fresh.preview)) throw new Error('This quality is no longer available.')
        current = fresh
        source = next
        return source
      }
      const expired = file.resolvedAt && Date.now() - file.resolvedAt >= RENEW_AFTER_MS
      if (!stream) {
        if (expired && file.isVideo) await refresh()
        if (!current.downloadUrl) throw new Error('The original file is unavailable. Reopen this share.')
        saveFile(current.downloadUrl, file.filename)
        return
      }
      function progress(done: number, total: number, bytes = 0) {
        if (signal.aborted) return
        downloadedBytes.value = bytes
        downloadStage.value = 'segments'
        downloadProgress.value = { done, total }
      }

      async function waitForResume(offline: boolean) {
        signal.throwIfAborted()
        if (offline) interrupted.value = paused.value = true
        if (!paused.value) return
        await new Promise<void>(resolve => {
          const finish = () => {
            signal.removeEventListener('abort', finish)
            resume.delete(finish)
            resolve()
          }
          resume.add(finish)
          signal.addEventListener('abort', finish, { once: true })
        })
      }

      const base = file.filename.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, '') || 'video'
      let handle: FileSystemFileHandle | undefined
      if (diskFormat) {
        const host = window as Window & { showSaveFilePicker?: SavePicker }
        if (!host.showSaveFilePicker) throw new Error('Disk streaming is unavailable in this browser.')
        handle = await host.showSaveFilePicker({ suggestedName: base + '.' + diskFormat })
        signal.throwIfAborted()
      }
      if (expired) await refresh()
      const expected = Math.max(current.duration ?? 0, duration && Number.isFinite(duration) ? duration : 0) || undefined
      const options = { source, signal, duration: expected, progress, renew: refresh, waitForResume }
      const writer = await handle?.createWritable()
      if (!signal.aborted) writingToDisk.value = Boolean(writer)
      if (writer && diskFormat === 'ts') {
        await saveTeraboxStream({ ...options, writer })
        if (!signal.aborted) savedExport.value = { filename: handle?.name || base + '.ts', size: downloadedBytes.value }
        return
      }
      let outputSize = 0
      const result = await exportTeraboxMp4({
        ...options, writer,
        onStage(stage) { if (!signal.aborted) downloadStage.value = stage },
        onOutput(size) { outputSize = size },
      })
      signal.throwIfAborted()
      if (result) {
        const { blob, extension } = result
        usedTsFallback.value = extension === '.ts'
        saveFile(blob, base + extension)
        savedExport.value = { filename: base + extension, size: blob.size }
      } else {
        savedExport.value = { filename: handle?.name || base + '.mp4', size: outputSize }
      }
    })
  }

  function downloadZip(files: TeraboxFile[]) {
    return runDownload('zip', async signal => {
      const total = files.length
      if (!total || files.some(file => !file.downloadUrl)) throw new Error('ZIP requires original file links.')
      if (files.reduce((sum, file) => sum + file.size, 0) > MAX_DOWNLOAD_BYTES) {
        throw new Error('The selection exceeds the 512 MiB browser ZIP limit. Select fewer files.')
      }
      downloadProgress.value = { done: 0, total }
      const { default: JSZip } = await import('jszip')
      const zip = new JSZip()
      const budget = { remaining: MAX_DOWNLOAD_BYTES }
      const paths = new Set<string>()
      for (const [index, file] of files.entries()) {
        signal.throwIfAborted()
        const response = await fetch(teraboxMediaUrl(file.downloadUrl!), { signal, redirect: 'error' })
        const bytes = await readTeraboxDownload(response, budget, signal)
        signal.throwIfAborted()
        zip.file(safeZipEntryPath(file, paths), bytes)
        downloadProgress.value = { done: index + 1, total }
      }
      const blob = await packageTeraboxZip(zip, signal)
      signal.throwIfAborted()
      saveFile(blob, 'terabox-files.zip')
    })
  }

  return {
    isDownloading, downloadStage, downloadProgress, downloadError, usedTsFallback, downloadName, downloadedBytes, savedExport,
    cancelDownload, downloadFile, downloadZip, canSaveToDisk, writingToDisk, paused, interrupted, togglePause,
  }
}
