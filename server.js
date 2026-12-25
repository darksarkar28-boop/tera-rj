// Resolve the deployment artifact at runtime so generated Nitro globals stay out of source typechecking.
const entry = new URL('./.output/server/index.mjs', import.meta.url)
await import(entry.href)
