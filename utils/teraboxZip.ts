function safePart(part: string): string {
  let name = part.trim().replace(/[\x00-\x1f<>:"|?*\x7f]/g, '_').replace(/[. ]+$/, '')
  if (/^(?:con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(name) || name === '__proto__') name = '_' + name
  return name
}

export function safeZipEntryPath(file: { filename: string; path?: string }, used: Set<string>): string {
  const path = (file.path || file.filename).split(/[\\/]+/).map(safePart).filter(Boolean)
  const leaf = path.pop() || 'terabox-file'
  const dot = leaf.lastIndexOf('.')
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf
  const ext = leaf.slice(stem.length)
  let candidate = [...path, leaf].join('/')
  let suffix = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = [...path, stem + ' (' + suffix++ + ')' + ext].join('/')
  }
  used.add(candidate.toLowerCase())
  return candidate
}

export async function packageTeraboxZip(zip: import('jszip'), signal: AbortSignal) {
  signal.throwIfAborted()
  const stream = zip.generateInternalStream({ type: 'uint8array', streamFiles: true })
  return new Promise<Blob>((resolve, reject) => {
    const parts: Blob[] = []
    function cancel() {
      stream.pause()
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    stream.on('data', chunk => {
      parts.push(new Blob([new Uint8Array(chunk)]))
    })
    stream.on('error', error => {
      signal.removeEventListener('abort', cancel)
      reject(error)
    })
    stream.on('end', () => {
      signal.removeEventListener('abort', cancel)
      resolve(new Blob(parts, { type: 'application/zip' }))
    })
    stream.resume()
  })
}
