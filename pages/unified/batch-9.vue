<script setup lang="ts">
import { computed, ref } from 'vue'

type FeatureKey = 'f41' | 'f42' | 'f43' | 'f44' | 'f45'

interface BatchRecord {
  id: string
  tenant_id: string
  status: string
  version: number
  audit_checksum: string
  updated_at: string
  payload_json: string
}

const FEATURES: Array<{
  key: FeatureKey
  code: string
  title: string
  endpoint: string
  defaultPayload: Record<string, unknown>
}> = [
  {
    key: 'f41',
    code: 'R31-F41',
    title: 'RFC-8188 Streaming Zero-Knowledge E2EE Transfer',
    endpoint: '/api/v2/tera_rj/rfc-8188-streaming-zero-knowledge-e2ee-transfer',
    defaultPayload: {
      total_bytes: 104857600,
      record_size_bytes: 65536,
      salt_hex: 'a'.repeat(32),
      key_commitment_sha256: 'b'.repeat(64),
      enc_throughput_mbps: 190,
      indexeddb_resume_cursor: 0,
      r2_object_key: 'e2ee/drops/release-pack.enc',
    },
  },
  {
    key: 'f42',
    code: 'R31-F42',
    title: 'Hybrid WebRTC P2P + R2 Overflow Relay',
    endpoint: '/api/v2/tera_rj/hybrid-webrtc-p2p-r2-overflow-relay',
    defaultPayload: {
      room_id: 'pairdrop-studio-01',
      dtls_fingerprint_sha256: 'c'.repeat(64),
      relay_mode: 'p2p-direct',
      failover_latency_ms: 165,
      nat_type: 'cone',
      simulate_peer_disconnect: false,
    },
  },
  {
    key: 'f43',
    code: 'R31-F43',
    title: 'Resumable TUS v2 Multipart Edge Uploader',
    endpoint: '/api/v2/tera_rj/resumable-tus-v2-multipart-edge-uploader',
    defaultPayload: {
      upload_length: 10485760,
      upload_offset: 1048576,
      filename: 'master-render-4k.mp4',
      content_type: 'video/mp4',
      parts: [{ part_number: 1, byte_length: 1048576, sha256: 'd'.repeat(64) }],
      orphan_ttl_hours: 24,
    },
  },
  {
    key: 'f44',
    code: 'R31-F44',
    title: 'Burn-After-N-Downloads & Time-Lock Policy Engine',
    endpoint: '/api/v2/tera_rj/burn-after-n-downloads-time-lock-policy-engine',
    defaultPayload: {
      resource_id: 'vault-contract-pdf-01',
      max_downloads: 2,
      downloads_used: 0,
      expires_at: '2027-01-31T23:59:59.000Z',
      auto_shred_on_burn: true,
    },
  },
  {
    key: 'f45',
    code: 'R31-F45',
    title: 'Bring-Your-Own-Bucket (CF R2 / S3 / B2 / MinIO)',
    endpoint: '/api/v2/tera_rj/bring-your-own-bucket-r2-s3-b2-minio',
    defaultPayload: {
      provider: 'r2',
      bucket_name: 'sovereign-edge-media',
      region: 'auto',
      endpoint_url: 'https://account.r2.cloudflarestorage.com',
      access_key_id: 'AKIAEXAMPLE12345',
      secret_access_key: 'super-secret-r2-bucket-key-value-2026',
      cors_verified: true,
      setup_seconds: 38,
    },
  },
]

const activeKey = ref<FeatureKey>('f41')
const apiKey = ref('')
const bearerToken = ref('')
const idempotencyKey = ref(`idem-b9-${Date.now()}`)
const payloadText = ref(JSON.stringify(FEATURES[0].defaultPayload, null, 2))
const records = ref<BatchRecord[]>([])
const loading = ref(false)
const errorMessage = ref('')
const statusBanner = ref<'idle' | 'success' | 'degraded' | 'error'>('idle')
const statusDetail = ref('')

const activeFeature = computed(() => FEATURES.find((f) => f.key === activeKey.value) ?? FEATURES[0])

function selectFeature(key: FeatureKey) {
  activeKey.value = key
  const found = FEATURES.find((f) => f.key === key)
  if (found) payloadText.value = JSON.stringify(found.defaultPayload, null, 2)
  idempotencyKey.value = `idem-${key}-${Date.now()}`
  errorMessage.value = ''
  statusBanner.value = 'idle'
  statusDetail.value = ''
}

function buildAuthHeaders(includeIdempotency = false): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey.value.trim()) headers['x-api-key'] = apiKey.value.trim()
  if (bearerToken.value.trim()) headers.Authorization = `Bearer ${bearerToken.value.trim()}`
  if (includeIdempotency) headers['Idempotency-Key'] = idempotencyKey.value.trim()
  return headers
}

async function loadRecords() {
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch(activeFeature.value.endpoint, { method: 'GET', headers: buildAuthHeaders(false) })
    const data = (await res.json()) as { ok?: boolean; records?: BatchRecord[]; error?: { message?: string } }
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = data.error?.message ?? `Request failed (${res.status})`
      return
    }
    records.value = data.records ?? []
    statusBanner.value = 'success'
    statusDetail.value = `Loaded ${records.value.length} record(s) for ${activeFeature.value.code}`
  } catch (err) {
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Network error'
  } finally {
    loading.value = false
  }
}

async function createRecord() {
  loading.value = true
  errorMessage.value = ''
  try {
    const parsed = JSON.parse(payloadText.value) as Record<string, unknown>
    const res = await fetch(activeFeature.value.endpoint, {
      method: 'POST',
      headers: buildAuthHeaders(true),
      body: JSON.stringify(parsed),
    })
    const data = (await res.json()) as { ok?: boolean; record?: BatchRecord; error?: { message?: string; code?: string } }
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = `${data.error?.code ?? res.status}: ${data.error?.message ?? 'Create failed'}`
      return
    }
    if (data.record?.status === 'DEGRADED_FALLBACK') {
      statusBanner.value = 'degraded'
      statusDetail.value = `Created ${data.record.id} in DEGRADED_FALLBACK mode`
    } else {
      statusBanner.value = 'success'
      statusDetail.value = `Created ${data.record?.id ?? 'record'} (v${data.record?.version ?? 1})`
    }
    idempotencyKey.value = `idem-${activeKey.value}-${Date.now()}`
    await loadRecords()
  } catch (err) {
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Invalid JSON payload'
  } finally {
    loading.value = false
  }
}

async function deleteRecord(id: string) {
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch(`${activeFeature.value.endpoint}?id=${encodeURIComponent(id)}`, { method: 'DELETE', headers: buildAuthHeaders(false) })
    const data = (await res.json()) as { ok?: boolean; error?: { message?: string } }
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = data.error?.message ?? `Delete failed (${res.status})`
      return
    }
    statusBanner.value = 'success'
    statusDetail.value = `Soft-deleted ${id}`
    await loadRecords()
  } catch (err) {
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Delete error'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-6xl space-y-6 p-6">
    <header class="rounded-xl border border-slate-700 bg-slate-900 p-5 text-slate-100">
      <h1 class="text-2xl font-bold">
        Batch 9 Unified Production Console (R31-F41 – R31-F45)
      </h1>
      <p class="mt-1 text-sm text-slate-300">
        Zero-Knowledge RFC-8188 E2EE, Hybrid WebRTC/R2 Relay, TUS v2 Multipart Upload, Ephemeral Burn Policies, and BYO-Bucket Storage
      </p>
    </header>

    <section class="grid gap-4 rounded-xl border border-slate-700 bg-slate-900/70 p-4 md:grid-cols-3">
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>API Key (`x-api-key`)</span>
        <input v-model="apiKey" type="password" placeholder="tera_rj_live_..." class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white">
      </label>
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>Session Bearer Token</span>
        <input v-model="bearerToken" type="password" placeholder="Optional signed token" class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white">
      </label>
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>Idempotency-Key</span>
        <input v-model="idempotencyKey" type="text" class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white">
      </label>
    </section>

    <nav class="flex flex-wrap gap-2" aria-label="Batch 9 Features">
      <button
        v-for="feat in FEATURES"
        :key="feat.key"
        type="button"
        class="rounded-lg border px-3 py-2 text-sm font-medium transition"
        :class="activeKey === feat.key ? 'border-emerald-400 bg-emerald-600 text-white' : 'border-slate-700 bg-slate-800 text-slate-200'"
        @click="selectFeature(feat.key)"
      >
        {{ feat.code }}
      </button>
    </nav>

    <div v-if="statusBanner === 'degraded'" role="status" class="rounded-lg border border-amber-400 bg-amber-950/60 p-3 text-sm text-amber-200">
      Degraded Fallback Active: {{ statusDetail }}
    </div>
    <div v-else-if="statusBanner === 'error' || errorMessage" role="alert" class="rounded-lg border border-rose-500 bg-rose-950/60 p-3 text-sm text-rose-200">
      {{ errorMessage }}
    </div>
    <div v-else-if="statusBanner === 'success' && statusDetail" role="status" class="rounded-lg border border-emerald-500 bg-emerald-950/60 p-3 text-sm text-emerald-200">
      {{ statusDetail }}
    </div>

    <section class="grid gap-6 lg:grid-cols-2">
      <div class="space-y-3 rounded-xl border border-slate-700 bg-slate-900 p-4">
        <h2 class="text-lg font-semibold text-white">
          {{ activeFeature.code }} — {{ activeFeature.title }}
        </h2>
        <p class="font-mono text-xs text-slate-400">
          {{ activeFeature.endpoint }}
        </p>
        <textarea v-model="payloadText" rows="14" class="w-full rounded border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100" />
        <div class="flex gap-3">
          <button type="button" :disabled="loading" class="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" @click="createRecord">
            {{ loading ? 'Working...' : 'POST Create / Replay' }}
          </button>
          <button type="button" :disabled="loading" class="rounded-lg border border-slate-600 bg-slate-800 px-4 py-2 text-sm font-semibold text-slate-100 disabled:opacity-50" @click="loadRecords">
            GET Refresh
          </button>
        </div>
      </div>

      <div class="space-y-3 rounded-xl border border-slate-700 bg-slate-900 p-4">
        <h2 class="text-lg font-semibold text-white">
          Persisted SQLite Records
        </h2>
        <p v-if="loading" class="text-sm text-slate-400">
          Loading records...
        </p>
        <p v-else-if="records.length === 0" class="text-sm text-slate-400">
          No active records for this tenant yet. Submit a payload or click GET Refresh.
        </p>
        <ul v-else class="space-y-3">
          <li v-for="rec in records" :key="rec.id" class="rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-slate-200">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono font-semibold text-emerald-300">{{ rec.id }}</span>
              <span class="rounded bg-slate-800 px-2 py-0.5 text-slate-300">{{ rec.status }} · v{{ rec.version }}</span>
              <button type="button" class="rounded bg-rose-700 px-2 py-1 text-white" @click="deleteRecord(rec.id)">
                Delete
              </button>
            </div>
            <p class="mt-1 truncate font-mono text-slate-400">
              checksum: {{ rec.audit_checksum }}
            </p>
          </li>
        </ul>
      </div>
    </section>
  </main>
</template>
