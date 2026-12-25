import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'

// Each stacked PR contributes four Nitro handlers. Advertise only complete sets.
const endpointsByBatch = Array.from({ length: 16 }, (_, index) => {
  const path = fileURLToPath(new URL(`./pages/unified/batch-${index + 1}.vue`, import.meta.url))
  return [...new Set(readFileSync(path, 'utf8').match(/\/api\/v2\/tera_rj\/[a-z0-9_-]+/g))]
})
const mounted = (endpoint: string) => ['get', 'post', 'patch', 'delete'].every(method =>
  existsSync(fileURLToPath(new URL(`./server${endpoint}.${method}.ts`, import.meta.url))))

const installed = (ids: (string | number)[]) => Object.fromEntries(ids.map(id => [id, true]))

export default defineNuxtConfig({
  appConfig: {
    r31WorkspaceFeatures: installed(endpointsByBatch[7].flatMap((path, i) => mounted(path) ? ['R31-F' + (36 + i)] : [])),
    r31Endpoints: installed(endpointsByBatch.flat().filter(mounted)),
    r31Batches: installed(endpointsByBatch.flatMap((paths, i) => paths.length === 5 && paths.every(mounted) ? [i + 1] : [])),
  },
  compatibilityDate: '2025-01-01',
  devtools: { enabled: false },
  telemetry: false,

  experimental: {
    appManifest: false,
  },

  css: ['~/assets/css/main.css'],

  modules: [
    '@vueuse/nuxt',
  ],

  vite: {
    // The player and transcoder are lazy vendor modules. Enforce separate ceilings
    // for those two bundles while keeping the existing 500 kB limit for app code.
    build: { chunkSizeWarningLimit: 710 },
    plugins: [
      tailwindcss(),
      {
        name: 'r31-client-size-budget',
        apply: 'build',
        enforce: 'post',
        generateBundle(_, bundle) {
          if (this.environment.config.build.ssr) return
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== 'chunk') continue
            const vendor = (name: string) => chunk.isDynamicEntry &&
              chunk.moduleIds.some(id => id.replaceAll('\\', '/').includes('/node_modules/' + name + '/'))
            const limit = vendor('mediabunny') ? 710 : vendor('hls.js') ? 605 : 500
            const bytes = Buffer.byteLength(chunk.code)
            if (bytes > limit * 1000) this.error(`${chunk.fileName} exceeds ${limit} kB (${bytes} bytes)`)
          }
        },
      },
    ],
  },

  app: {
    head: {
      title: 'rj-terabox — All-in-One Productivity Hub & Media Downloader',
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        {
          name: 'description',
          content: 'High-performance, ad-free personal web suite and multi-downloader for TikTok, Instagram, YouTube, Spotify, with AI background remover, QR code generator, and 80+ fonts.',
        },
        // Open Graph / Facebook / Discord / WhatsApp
        { property: 'og:type', content: 'website' },
        { property: 'og:site_name', content: 'rj-terabox' },
        { property: 'og:title', content: 'rj-terabox — All-in-One Productivity Hub & Media Downloader' },
        { property: 'og:description', content: 'High-performance, ad-free personal web suite and multi-downloader for TikTok, Instagram, YouTube, Spotify, with AI background remover, QR code generator, and 80+ fonts.' },
        { property: 'og:image:width', content: '1200' },
        { property: 'og:image:height', content: '630' },
        { property: 'og:image:type', content: 'image/jpeg' },
        { property: 'og:image:alt', content: 'rj-terabox — All-in-One Productivity Hub & Media Downloader' },
        // Twitter Cards
        { name: 'twitter:card', content: 'summary_large_image' },
        { name: 'twitter:title', content: 'rj-terabox — All-in-One Productivity Hub & Media Downloader' },
        { name: 'twitter:description', content: 'High-performance, ad-free personal web suite and multi-downloader for TikTok, Instagram, YouTube, Spotify, with AI background remover, QR code generator, and 80+ fonts.' },
      ],
      link: [
        { rel: 'icon', type: 'image/png', href: '/favicon.png' },
        { rel: 'shortcut icon', href: '/favicon.ico' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
        { rel: 'preconnect', href: 'https://api.fontshare.com' },
        {
          rel: 'stylesheet',
          href: 'https://api.fontshare.com/v2/css?f[]=cabinet-grotesk@500,700,800,900&f[]=satoshi@300,400,500,700,900&display=swap',
        },
      ],
    },
  },

  routeRules: {
    '/**': {
      headers: {
        'X-Frame-Options': 'SAMEORIGIN',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
      },
    },
  },

  nitro: {
    rollupConfig: { external: ['node:sqlite'] },
    hooks: {
      async compiled(nitro) {
        // Include the migration plan even in a standalone .output deployment.
        await cp(join(nitro.options.rootDir, 'db/migrations'), join(nitro.options.output.serverDir, 'db/migrations'), { recursive: true })
      },
    },
    storage: {
      cache: {
        driver: 'memory',
      },
    },
  },

  runtimeConfig: {
    removeBgApiKey: process.env.REMOVE_BG_API_KEY || '',
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqApiKeyBackup: process.env.GROQ_API_KEY_BACKUP || '',
    public: {
      siteUrl: '',
    },
  },
})
