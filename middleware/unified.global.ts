export default defineNuxtRouteMiddleware(to => {
  const batch = to.path.match(/^\/unified\/batch-(\d+)\/?$/)
  if (!batch) return
  const number = Number(batch[1])
  if (number !== 8 && !Object.hasOwn(useAppConfig().r31Batches, number)) {
    return abortNavigation(createError({ statusCode: 404, statusMessage: 'This feature group is not installed in this build' }))
  }
})
