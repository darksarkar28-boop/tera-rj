import { fetchTeraboxMedia, getTeraboxMedia, teraboxContentDisposition } from '../../utils/teraboxMedia'

export default defineEventHandler(async (event) => {
  const media = getTeraboxMedia(getQuery(event).id, 'segment')
  const range = getRequestHeader(event, 'range')
  if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
    throw createError({ statusCode: 416, statusMessage: 'Invalid media range' })
  }

  const { response } = await fetchTeraboxMedia(media, range)
  if (response.status === 416) {
    const contentRange = response.headers.get('content-range')
    if (contentRange) setHeader(event, 'Content-Range', contentRange)
    await response.body?.cancel()
    setResponseStatus(event, 416)
    return
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw createError({ statusCode: 502, statusMessage: 'TeraBox media is unavailable' })
  }

  setResponseStatus(event, response.status)
  setHeader(event, 'Cache-Control', 'no-store')
  setHeader(event, 'X-Content-Type-Options', 'nosniff')
  setHeader(event, 'Content-Security-Policy', "default-src 'none'; sandbox")
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() || ''
  const playable = /^(?:video|audio)\/[a-z0-9.+-]+$/.test(type) || type === 'text/vtt'
  setHeader(event, 'Content-Type', playable ? type : 'application/octet-stream')
  if (media.filename) setHeader(event, 'Content-Disposition', teraboxContentDisposition(media.filename))

  const encoding = response.headers.get('content-encoding')
  for (const name of ['accept-ranges', 'content-range', 'content-length']) {
    if (name === 'content-length' && encoding && encoding !== 'identity') continue
    const value = response.headers.get(name)
    if (value) setHeader(event, name, value)
  }
  return sendStream(event, response.body)
})
