export interface TeraboxFile {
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
