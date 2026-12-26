import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const methods = ['get', 'post', 'patch', 'delete']

export function workspaceFeatures(root: string) {
  const features: Record<string, boolean> = {}
  const endpoints: Record<string, boolean> = {}
  const batches: Record<number, boolean> = {}
  const seen = new Set<string>()
  for (let batch = 1; batch <= 16; batch++) {
    const page = readFileSync(join(root, 'pages/unified', `batch-${batch}.vue`), 'utf8')
    const entries = page.matchAll(/\b(?:id|code):\s*['"](R31-F\d{2})['"][^{}]*?\bendpoint:\s*['"](\/api\/v2\/tera_rj\/[a-z0-9_-]+)['"]/g)
    const expected = new Set(Array.from({ length: 5 }, (_, i) =>
      'R31-F' + String((batch - 1) * 5 + i + 1).padStart(2, '0')))
    let installed = 0
    for (const [, code, endpoint] of entries) {
      if (!expected.delete(code) || seen.has(endpoint)) throw new Error(`Invalid workspace registration: ${code} ${endpoint}`)
      seen.add(endpoint)
      if (!methods.every(method => existsSync(join(root, 'server', endpoint + '.' + method + '.ts')))) continue
      features[code] = true
      endpoints[endpoint] = true
      installed++
    }
    if (expected.size) throw new Error('Missing workspace registration: ' + [...expected].join(', '))
    if (installed === 5) batches[batch] = true
  }
  return { r31WorkspaceFeatures: features, r31Endpoints: endpoints, r31Batches: batches }
}
