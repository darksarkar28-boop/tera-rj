<script setup lang="ts">
import { ref, onMounted } from 'vue'

interface FeatureDef {
  id: string
  title: string
  endpoint: string
  samplePayload: Record<string, unknown>
}

interface StoredItem {
  id: string
  status: string
  version: number
  updated_at?: string
}

const FEATURES: FeatureDef[] = [
  {
    id: 'R31-F51',
    title: 'Authorized OAuth Cloud-Drive Multi-Stream Accelerator',
    endpoint: '/api/v2/tera_rj/authorized-oauth-cloud-drive-multi-stream-accelerator',
    samplePayload: {
      provider: 'gdrive',
      remote_file_id: 'gdrive_file_987654',
      oauth_token_verified: true,
      oauth_refresh_token: 'oauth_refresh_sample_token_123456',
      stream_concurrency: 8,
      file_size_bytes: 536870912,
      r2_edge_cache_enabled: true,
    },
  },
  {
    id: 'R31-F52',
    title: 'Multi-Cloud Direct Server-to-Server Copy (Zero Local BW)',
    endpoint: '/api/v2/tera_rj/multi-cloud-direct-server-to-server-copy-zero-local-bw',
    samplePayload: {
      source_provider: 'gdrive',
      dest_provider: 'r2',
      source_url: 'https://storage.example.com/source/50gb-archive.tar',
      dest_url: 'https://r2.example.com/dest/50gb-archive.tar',
      size_bytes: 53687091200,
      throughput_gbps: 2.6,
      token_expired: false,
    },
  },
  {
    id: 'R31-F53',
    title: 'Signed Ephemeral Direct-Link Generator & Bandwidth Cap',
    endpoint: '/api/v2/tera_rj/signed-ephemeral-direct-link-generator-bandwidth-cap',
    samplePayload: {
      object_key: 'releases/creator-pack-v11.zip',
      bound_ip_cidr: '203.0.113.0/24',
      allowed_country_codes: ['IN', 'US'],
      ttl_seconds: 3600,
      bandwidth_cap_bytes: 1073741824,
    },
  },
  {
    id: 'R31-F54',
    title: 'Smart Regional Edge Caching & Multi-CDN Prefetch',
    endpoint: '/api/v2/tera_rj/smart-regional-edge-caching-multi-cdn-prefetch',
    samplePayload: {
      object_key: 'media/trailer-4k.mp4',
      object_version: 'v2',
      target_regions: ['apac', 'eu', 'us-east'],
      ttl_seconds: 7200,
      geo_fenced: true,
      estimated_ttfb_ms: 24,
      cache_hit_ratio: 0.95,
    },
  },
  {
    id: 'R31-F55',
    title: 'R13 Desktop Companion One-Click Deep-Link Handoff',
    endpoint: '/api/v2/tera_rj/r13-desktop-companion-one-click-deep-link-handoff',
    samplePayload: {
      bundle_name: 'studio-assets-200gb',
      file_count: 120,
      total_bytes: 214748364800,
      r13_installed: true,
      token_ttl_seconds: 120,
      handoff_latency_ms: 210,
    },
  },
]

const selectedFeature = ref<FeatureDef>(FEATURES[0])
const token = ref('')
const items = ref<StoredItem[]>([])
const loading = ref(false)
const errorMsg = ref('')
const statusMsg = ref('')
const degradedMode = ref(false)

function authHeaders(withKey = false): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token.value.trim()) {
    headers.Authorization = `Bearer ${token.value.trim()}`
  }
  if (withKey) {
    headers['Idempotency-Key'] = `ui-${selectedFeature.value.id}-${Date.now()}`
  }
  return headers
}

async function loadRecords() {
  loading.value = true
  errorMsg.value = ''
  statusMsg.value = ''
  try {
    const res = await fetch(selectedFeature.value.endpoint, { headers: authHeaders(false) })
    const data = await res.json()
    if (!res.ok || !data.ok) {
      errorMsg.value = data?.error?.message || `HTTP ${res.status}`
      items.value = []
      return
    }
    const list = (data.records ?? data.data?.records ?? []) as StoredItem[]
    items.value = list
    degradedMode.value = list.some((r) => r.status === 'DEGRADED_FALLBACK')
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Network error'
  } finally {
    loading.value = false
  }
}

async function createSample() {
  loading.value = true
  errorMsg.value = ''
  statusMsg.value = ''
  try {
    const res = await fetch(selectedFeature.value.endpoint, {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(selectedFeature.value.samplePayload),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) {
      errorMsg.value = data?.error?.message || `HTTP ${res.status}`
      return
    }
    statusMsg.value = `Created ${data.record?.id ?? 'record'} (${res.status})`
    await loadRecords()
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Network error'
  } finally {
    loading.value = false
  }
}

async function removeRecord(id: string) {
  loading.value = true
  errorMsg.value = ''
  statusMsg.value = ''
  try {
    const res = await fetch(`${selectedFeature.value.endpoint}?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: authHeaders(false),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) {
      errorMsg.value = data?.error?.message || `HTTP ${res.status}`
      return
    }
    statusMsg.value = `Soft-deleted ${id}`
    await loadRecords()
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Network error'
  } finally {
    loading.value = false
  }
}

function selectFeature(feat: FeatureDef) {
  selectedFeature.value = feat
  loadRecords()
}

onMounted(() => {
  if (token.value.trim()) loadRecords()
})
</script>

<template>
  <main class="mx-auto max-w-5xl p-6 space-y-6">
    <header class="space-y-1">
      <h1 class="text-2xl font-semibold">tera-rj Batch 11 Console (R31-F51 – R31-F55)</h1>
      <p class="text-sm text-gray-600">
        Authenticated CRUD workspace for OAuth drive acceleration, multi-cloud S2S copy, signed ephemeral links, regional edge caching, and R13 deep-link handoff.
      </p>
    </header>

    <section class="flex flex-wrap gap-2">
      <button
        v-for="feat in FEATURES"
        :key="feat.id"
        type="button"
        class="rounded border px-3 py-1.5 text-sm"
        :class="selectedFeature.id === feat.id ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-800 border-gray-300'"
        @click="selectFeature(feat)"
      >
        {{ feat.id }}
      </button>
    </section>

    <section class="rounded border border-gray-200 p-4 space-y-3">
      <div class="flex flex-wrap items-center gap-3">
        <input
          v-model="token"
          type="password"
          placeholder="Bearer session token"
          class="flex-1 min-w-[240px] rounded border border-gray-300 px-3 py-1.5 text-sm"
        >
        <button type="button" class="rounded bg-gray-800 px-3 py-1.5 text-sm text-white" @click="loadRecords">
          Refresh
        </button>
        <button type="button" class="rounded bg-blue-600 px-3 py-1.5 text-sm text-white" @click="createSample">
          Create Sample
        </button>
      </div>
      <div class="text-xs text-gray-500">Endpoint: <code>{{ selectedFeature.endpoint }}</code></div>
    </section>

    <div v-if="loading" class="rounded border border-gray-200 p-4 text-sm text-gray-600">Loading records...</div>
    <div v-if="errorMsg" class="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">{{ errorMsg }}</div>
    <div v-if="statusMsg" class="rounded border border-green-300 bg-green-50 p-3 text-sm text-green-700">{{ statusMsg }}</div>
    <div v-if="degradedMode" class="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
      One or more jobs are running in DEGRADED_FALLBACK mode.
    </div>

    <section v-if="!loading && items.length === 0" class="rounded border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
      No records found for {{ selectedFeature.id }}. Provide a valid Bearer token and create a sample record.
    </section>

    <section v-else class="overflow-x-auto rounded border border-gray-200">
      <table class="min-w-full divide-y divide-gray-200 text-sm">
        <thead class="bg-gray-50">
          <tr>
            <th class="px-4 py-2 text-left font-medium">ID</th>
            <th class="px-4 py-2 text-left font-medium">Status</th>
            <th class="px-4 py-2 text-left font-medium">Version</th>
            <th class="px-4 py-2 text-right font-medium">Actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-100">
          <tr v-for="item in items" :key="item.id">
            <td class="px-4 py-2 font-mono text-xs">{{ item.id }}</td>
            <td class="px-4 py-2">{{ item.status }}</td>
            <td class="px-4 py-2">v{{ item.version }}</td>
            <td class="px-4 py-2 text-right">
              <button type="button" class="text-xs text-red-600 hover:underline" @click="removeRecord(item.id)">
                Delete
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </main>
</template>
