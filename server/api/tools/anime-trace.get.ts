import { defineEventHandler, createError, getRequestIP } from 'h3'
import type { TraceMoeMeResponse } from '~/types/anime'
import { serviceBase } from '~/server/utils/serviceEndpoints'

export default defineEventHandler(async (event) => {
  try {
    const clientIp = getRequestIP(event, { xForwardedFor: true })
    const base = serviceBase('TRACE_MOE_API_URL', 'https://api.trace.moe')
    const res = await $fetch<TraceMoeMeResponse>(`${base}/me`, {
      method: 'GET',
      headers: {
        'User-Agent': 'rj-terabox/1.0',
        ...(clientIp ? { 'X-Forwarded-For': clientIp } : {})
      },
      timeout: 15000
    })
    return res
  } catch (err: any) {
    const status = err.statusCode || err.response?.status || 500
    throw createError({
      statusCode: status,
      statusMessage: err.message || 'Failed to fetch trace.moe quota'
    })
  }
})
