export function providerUrl(base: string, path: string): URL {
  const url = new URL(base)
  const localHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid provider base URL')
  }
  url.pathname = url.pathname.replace(/\/$/, '') + path
  return url
}

export function workerRequest(body: object) {
  const token = process.env.TERABOX_WORKER_TOKEN?.trim()
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  return {
    url: providerUrl(process.env.TERABOX_WORKER_URL?.trim() ?? '', ''),
    options: { method: 'POST', headers, body: JSON.stringify(body) },
  }
}
