import type { RenewTeraboxFile, TeraboxFile } from '~/types/terabox'
import {
  downloadTeraboxMp4, MAX_DOWNLOAD_BYTES, readTeraboxDownload, saveTeraboxStream, teraboxMediaUrl, type HlsDownloadStage,
} from '~/utils/teraboxHls'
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
  const usedTsFallback = ref(false)
  const canSaveToDisk = ref(false)
  const writingToDisk = ref(false)
  const paused = ref(false)
  const interrupted = ref(false)
  let resume: (() => void) | undefined
  onMounted(() => {
    canSaveToDisk.value = window.isSecureContext && 'showSaveFilePicker' in window
  })

  function togglePause() {
    paused.value = !paused.value
    if (!paused.value) {
      interrupted.value = false
      resume?.()
    }
  }

  function resetDiskState() {
    writingToDisk.value = paused.value = interrupted.value = false
    resume = undefined
  }
  let request: AbortController | undefined

  function cancelDownload() {
    request?.abort()
    resetDiskState()
    request = undefined
    isDownloading.value = false
    downloadProgress.value = null
    downloadError.value = ''
    usedTsFallback.value = false
  }

  async function runDownload(stage: 'playlist' | 'zip', task: (signal: AbortSignal) => Promise<void>) {
    if (isDownloading.value) return
    const controller = new AbortController()
    request = controller
    isDownloading.value = true
    downloadError.value = ''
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

  function downloadFile(file: TeraboxFile, stream = '', saveToDisk = false, duration?: number) {
    return runDownload('playlist', async signal => {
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
      function progress(done: number, total: number) {
        if (signal.aborted) return
        downloadStage.value = 'segments'
        downloadProgress.value = { done, total }
      }
      const expected = Math.max(file.duration ?? 0, duration && Number.isFinite(duration) ? duration : 0) || undefined
      if (saveToDisk) {
        const host = window as Window & { showSaveFilePicker?: SavePicker }
        if (!host.showSaveFilePicker) throw new Error('Disk streaming is unavailable in this browser.')
        const handle = await host.showSaveFilePicker({
          suggestedName: file.filename.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, '') + '.ts',
        })
        signal.throwIfAborted()
        if (expired) await refresh()
        writingToDisk.value = true
        const writer = await handle.createWritable()
        await saveTeraboxStream({
          writer, source, signal, duration: expected, progress, renew: refresh,
          async waitForResume(offline) {
            signal.throwIfAborted()
            if (offline) interrupted.value = paused.value = true
            if (!paused.value) return
            await new Promise<void>(resolve => {
              const finish = () => {
                signal.removeEventListener('abort', finish)
                resume = undefined
                resolve()
              }
              resume = finish
              signal.addEventListener('abort', finish, { once: true })
            })
          },
        })
        return
      }
      if (expired) await refresh()
      const { blob, extension } = await downloadTeraboxMp4(source, signal, progress, stage => {
        if (!signal.aborted) downloadStage.value = stage
      }, expected)
      signal.throwIfAborted()
      usedTsFallback.value = extension === '.ts'
      saveFile(blob, file.filename.replace(/\.[^.]+$/, '') + extension)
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
    isDownloading, downloadStage, downloadProgress, downloadError, usedTsFallback,
    cancelDownload, downloadFile, downloadZip, canSaveToDisk, writingToDisk, paused, interrupted, togglePause,
  }
}
