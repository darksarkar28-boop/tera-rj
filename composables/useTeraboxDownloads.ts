import type { TeraboxFile } from '~/types/terabox'
import {
  downloadTeraboxMp4, MAX_DOWNLOAD_BYTES, readTeraboxDownload, teraboxMediaUrl, type HlsDownloadStage,
} from '~/utils/teraboxHls'
import { packageTeraboxZip, safeZipEntryPath } from '~/utils/teraboxZip'

function saveFile(source: string | Blob, filename: string) {
  const link = document.createElement('a')
  link.href = typeof source === 'string' ? teraboxMediaUrl(source) : URL.createObjectURL(source)
  link.download = filename
  link.click()
  if (typeof source !== 'string') window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000)
}

export function useTeraboxDownloads() {
  const isDownloading = ref(false)
  const downloadStage = ref<HlsDownloadStage | 'zip'>('playlist')
  const downloadProgress = ref<{ done: number; total: number } | null>(null)
  const downloadError = ref('')
  const usedTsFallback = ref(false)
  let request: AbortController | undefined

  function cancelDownload() {
    request?.abort()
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
      if (!controller.signal.aborted) {
        downloadError.value = error instanceof Error ? error.message : 'Download failed.'
      }
    } finally {
      if (request === controller) {
        request = undefined
        isDownloading.value = false
        downloadProgress.value = null
      }
    }
  }

  function downloadFile(file: TeraboxFile, stream = '') {
    return runDownload('playlist', async signal => {
      if (!stream) {
        if (file.downloadUrl) saveFile(file.downloadUrl, file.filename)
        return
      }
      const { blob, extension } = await downloadTeraboxMp4(stream, signal, (done, total) => {
        if (!signal.aborted) downloadProgress.value = { done, total }
      }, stage => {
        if (!signal.aborted) downloadStage.value = stage
      })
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
    cancelDownload, downloadFile, downloadZip,
  }
}
