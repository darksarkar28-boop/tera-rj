import { defineEventHandler, readBody, createError, setResponseHeader } from 'h3'
import type { TraceMoeResponse } from '~/types/anime'
import { validateSafeUrl, checkRateLimit } from '~/server/utils/security'
import { serviceBase } from '~/server/utils/serviceEndpoints'

export default defineEventHandler(async (event) => {
  // 1. IP Rate Limiting (20 requests / minute)
  const clientIp = getRequestIP(event, { xForwardedFor: true }) || 'unknown'
  const rate = checkRateLimit(`anime-trace:${clientIp}`, 20, 60)
  if (!rate.allowed) {
    throw createError({
      statusCode: 429,
      statusMessage: 'Rate limit exceeded. Please wait a moment before searching again.',
    })
  }

  const body = await readBody(event)
  const url = typeof body?.url === 'string' ? body.url : ''
  const imageBase64 = typeof body?.imageBase64 === 'string' ? body.imageBase64 : ''
  const cutBorders = body?.cutBorders ?? true

  if (!url && !imageBase64) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Either image URL or imageBase64 must be provided'
    })
  }

  // 2. SSRF Protection on image URL
  if (url) {
    const safeCheck = validateSafeUrl(url)
    if (!safeCheck.valid) {
      throw createError({
        statusCode: 400,
        statusMessage: safeCheck.error || 'Invalid or forbidden image URL'
      })
    }
  }

  const queryParams = new URLSearchParams()
  queryParams.set('anilistInfo', '')
  if (cutBorders) {
    queryParams.set('cutBorders', '')
  }

  if (url) queryParams.set('url', url)
  const base = serviceBase('TRACE_MOE_API_URL', 'https://api.trace.moe')

  try {
    const image = !url && imageBase64
      ? Buffer.from(imageBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64')
      : undefined
    const response = await $fetch.raw<TraceMoeResponse>(`${base}/search?${queryParams}`, {
      method: image ? 'POST' : 'GET',
      body: image,
      headers: {
        'User-Agent': 'rj-terabox/1.0',
        ...(image ? { 'Content-Type': 'image/jpeg' } : {}),
      },
      timeout: 25000,
    })
    for (const name of ['x-ratelimit-remaining', 'ratelimit-remaining']) {
      const remaining = response.headers.get(name)
      if (remaining !== null) setResponseHeader(event, name, remaining)
    }
    return response._data
  } catch (err: any) {
    const status = err.statusCode || err.response?.status || 500
    const msg = err.data?.error || err.message || 'Failed to search anime scene'
    throw createError({
      statusCode: status,
      statusMessage: msg
    })
  }
})
