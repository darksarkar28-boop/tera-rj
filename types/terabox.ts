export interface TeraboxFile {
  source?: 'hnn-worker' | 'apisku' | 'public-page' | 'direct-cookie' | 'cf-worker' | 'public-copy'
  fileKey?: string
  duration?: number
  preview?: boolean
  resolvedAt?: number
  filename: string
  path?: string
  category: 'video' | 'image' | 'audio' | 'pdf' | 'archive' | 'file'
  size: number
  isVideo: boolean
  thumbnail?: string
  streamUrl?: string
  qualities?: { label: string; streamUrl: string }[]
  downloadUrl?: string
  playbackUrl?: string
  previewUrl?: string
}

export type RenewTeraboxFile = (file: TeraboxFile, signal: AbortSignal) => Promise<TeraboxFile>
export type FindPublicVideo = (file: TeraboxFile, signal: AbortSignal) => Promise<TeraboxFile | undefined>
