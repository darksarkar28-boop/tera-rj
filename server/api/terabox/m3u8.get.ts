import { fetchTeraboxMedia, getTeraboxMedia, readTeraboxPlaylist, rewriteTeraboxPlaylist } from '../../utils/teraboxMedia'

export default defineEventHandler(async (event) => {
  const media = getTeraboxMedia(getQuery(event).id, 'playlist')
  const { response, url } = await fetchTeraboxMedia(media)
  if (!response.ok) {
    await response.body?.cancel()
    throw createError({ statusCode: 502, statusMessage: 'TeraBox playlist is unavailable' })
  }

  const playlist = rewriteTeraboxPlaylist(await readTeraboxPlaylist(response), url, media)
  setHeader(event, 'Content-Type', 'application/vnd.apple.mpegurl')
  setHeader(event, 'Cache-Control', 'no-store')
  return playlist
})
