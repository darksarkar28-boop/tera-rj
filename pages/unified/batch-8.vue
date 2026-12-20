<script setup lang="ts">
import { computed, ref } from 'vue'

type FeatureKey = 'f36' | 'f37' | 'f38' | 'f39' | 'f40'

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
    key: 'f36',
    code: 'R31-F36',
    title: 'Active-Active Multi-Region Geo-Replication',
    endpoint: '/api/v2/tera_rj/active-active-multi-region-geo-replication',
    defaultPayload: {
      home_region: 'ap-south-1',
      replica_regions: ['ap-south-1', 'eu-central-1', 'us-east-1'],
      quorum_size: 2,
      replication_mode: 'active-active',
      edge_ttfb_ms: 42,
      simulate_region_outage: false,
    },
  },
  {
    key: 'f37',
    code: 'R31-F37',
    title: 'Cross-Org Federated Sharing & Data Marketplace',
    endpoint: '/api/v2/tera_rj/cross-org-federated-sharing-data-marketplace',
    defaultPayload: {
      source_org_id: 'org_alpha',
      target_org_id: 'org_beta',
      offered_capabilities: ['media.stream.read', 'qa.audit.read'],
      required_capabilities: ['media.stream.read'],
      federation_grant_secret: 'fed_secret_rotation_token_2026',
      negotiation_latency_ms: 19,
      listing_tier: 'partner',
    },
  },
  {
    key: 'f38',
    code: 'R31-F38',
    title: 'Standalone Web Application',
    endpoint: '/api/v2/tera_rj/standalone-web-application',
    defaultPayload: {
      user_id: 'usr_creator_01',
      workspace_route: '/player',
      onboarding_steps_completed: ['connect_link', 'verify_player'],
      command_palette_shortcuts: ['Cmd+K', 'Cmd+Shift+P'],
      wcag_high_contrast: false,
      sibling_services_offline: false,
      lcp_ms: 780,
      cls: 0.02,
      inp_ms: 45,
      plan_tier: 'pro',
    },
  },
  {
    key: 'f39',
    code: 'R31-F39',
    title: 'Standalone Desktop Application',
    endpoint: '/api/v2/tera_rj/standalone-desktop-application',
    defaultPayload: {
      device_id: 'tauri-mac-studio-01',
      platform: 'macos14',
      last_seq: 12,
      pending_ops: [
        { op_id: 'op_1', kind: 'media_matting', payload_hash: 'a'.repeat(64) },
      ],
      air_gapped_mode: false,
      gpu_backend: 'metal',
      keychain_token_ref: 'keychain_ref_secure_998877',
      cold_launch_ms: 820,
      idle_ram_mb: 118,
    },
  },
  {
    key: 'f40',
    code: 'R31-F40',
    title: 'Final Platform Integration (P8 Aether Edge & Geo Suite)',
    endpoint: '/api/v2/tera_rj/final-platform-integration',
    defaultPayload: {
      platform_id: 'P8-AETHER-EDGE-GEO',
      participating_repos: ['R28', 'R25', 'R13', 'R31', 'R32', 'R03'],
      binding_status: 'ACTIVE',
      oidc_subject: 'oidc|tenant-ops-01',
      degraded_peers: [],
      sdk_hop_overhead_ms: 11,
      fallback_switch_ms: 95,
    },
  },
]

const activeKey = ref<FeatureKey>('f36')
const apiKey = ref('')
const bearerToken = ref('')
const idempotencyKey = ref(`idem-b8-${Date.now()}`)
const payloadText = ref(JSON.stringify(FEATURES[0].defaultPayload, null, 2))
const records = ref<BatchRecord[]>([])
const bootstrapResult = ref<Record<string, unknown> | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const statusBanner = ref<'idle' | 'success' | 'degraded' | 'error'>('idle')
const statusDetail = ref('')

const activeFeature = computed(() => FEATURES.find((f) => f.key === activeKey.value) ?? FEATURES[0])

function selectFeature(key: FeatureKey) {
  activeKey.value = key
  const found = FEATURES.find((f) => f.key === key)
  if (found) {
    payloadText.value = JSON.stringify(found.defaultPayload, null, 2)
  }
  idempotencyKey.value = `idem-${key}-${Date.now()}`
  errorMessage.value = ''
  statusBanner.value = 'idle'
  statusDetail.value = ''
}

function buildAuthHeaders(includeIdempotency = false): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (apiKey.value.trim()) {
    headers['x-api-key'] = apiKey.value.trim()
  }
  if (bearerToken.value.trim()) {
    headers.Authorization = `Bearer ${bearerToken.value.trim()}`
  }
  if (includeIdempotency) {
    headers['Idempotency-Key'] = idempotencyKey.value.trim()
  }
  return headers
}

async function loadRecords() {
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch(activeFeature.value.endpoint, {
      method: 'GET',
      headers: buildAuthHeaders(false),
    })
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
    const data = (await res.json()) as {
      ok?: boolean
      record?: BatchRecord
      error?: { message?: string; code?: string }
    }
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = `${data.error?.code ?? res.status}: ${data.error?.message ?? 'Create failed'}`
      return
    }
    if (data.record?.status === 'DEGRADED_FALLBACK') {
      statusBanner.value = 'degraded'
      statusDetail.value = `Created ${data.record.id} in DEGRADED_FALLBACK standalone mode`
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
    const res = await fetch(`${activeFeature.value.endpoint}?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildAuthHeaders(false),
    })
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
    errorMessage.value = err instanceof Error ? err.message : 'Delete network error'
  } finally {
    loading.value = false
  }
}

async function fetchWebBootstrap() {
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch('/api/v2/session/bootstrap', {
      method: 'GET',
      headers: buildAuthHeaders(false),
    })
    const data = (await res.json()) as { ok?: boolean; bootstrap?: Record<string, unknown>; error?: { message?: string } }
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = data.error?.message ?? `Bootstrap failed (${res.status})`
      return
    }
    bootstrapResult.value = data.bootstrap ?? null
    statusBanner.value = 'success'
    statusDetail.value = 'Bootstrapped standalone web shell session via /api/v2/session/bootstrap'
  } catch (err) {
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Bootstrap error'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-6xl space-y-6 p-6">
    <header class="rounded-xl border border-slate-700 bg-slate-900 p-5 text-slate-100">
      <h1 class="text-2xl font-bold">
        Batch 8 Unified Production Console (R31-F36 – R31-F40)
      </h1>
      <p class="mt-1 text-sm text-slate-300">
        Geo-Replication, Cross-Org Federation, Standalone Web Shell, Native Desktop Sync, and P8 Aether Platform Integration
      </p>
    </header>

    <section class="grid gap-4 rounded-xl border border-slate-700 bg-slate-900/70 p-4 md:grid-cols-3">
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>API Key (`x-api-key`)</span>
        <input
          v-model="apiKey"
          type="password"
          placeholder="tera_rj_live_..."
          class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>Session Bearer Token</span>
        <input
          v-model="bearerToken"
          type="password"
          placeholder="Optional signed token"
          class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs text-slate-300">
        <span>Idempotency-Key</span>
        <input
          v-model="idempotencyKey"
          type="text"
          class="rounded border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white"
        >
      </label>
    </section>

    <nav class="flex flex-wrap gap-2" aria-label="Batch 8 Features">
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
      <button
        type="button"
        class="ml-auto rounded-lg border border-sky-500 bg-sky-700 px-3 py-2 text-sm font-medium text-white"
        @click="fetchWebBootstrap"
      >
        GET /api/v2/session/bootstrap
      </button>
    </nav>

    <div
      v-if="statusBanner === 'degraded'"
      role="status"
      class="rounded-lg border border-amber-400 bg-amber-950/60 p-3 text-sm text-amber-200"
    >
      Degraded Standalone Fallback Active: {{ statusDetail }}
    </div>
    <div
      v-else-if="statusBanner === 'error' || errorMessage"
      role="alert"
      class="rounded-lg border border-rose-500 bg-rose-950/60 p-3 text-sm text-rose-200"
    >
      {{ errorMessage }}
    </div>
    <div
      v-else-if="statusBanner === 'success' && statusDetail"
      role="status"
      class="rounded-lg border border-emerald-500 bg-emerald-950/60 p-3 text-sm text-emerald-200"
    >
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
        <textarea
          v-model="payloadText"
          rows="14"
          class="w-full rounded border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100"
        />
        <div class="flex gap-3">
          <button
            type="button"
            :disabled="loading"
            class="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            @click="createRecord"
          >
            {{ loading ? 'Working...' : 'POST Create / Replay' }}
          </button>
          <button
            type="button"
            :disabled="loading"
            class="rounded-lg border border-slate-600 bg-slate-800 px-4 py-2 text-sm font-semibold text-slate-100 disabled:opacity-50"
            @click="loadRecords"
          >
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
          <li
            v-for="rec in records"
            :key="rec.id"
            class="rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-slate-200"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono font-semibold text-emerald-300">{{ rec.id }}</span>
              <span class="rounded bg-slate-800 px-2 py-0.5 text-slate-300">{{ rec.status }} · v{{ rec.version }}</span>
              <button
                type="button"
                class="rounded bg-rose-700 px-2 py-1 text-white"
                @click="deleteRecord(rec.id)"
              >
                Delete
              </button>
            </div>
            <p class="mt-1 truncate font-mono text-slate-400">
              checksum: {{ rec.audit_checksum }}
            </p>
          </li>
        </ul>

        <div v-if="bootstrapResult" class="mt-4 rounded-lg border border-sky-700 bg-slate-950 p-3">
          <h3 class="text-xs font-semibold text-sky-300">
            Session Bootstrap Snapshot
          </h3>
          <pre class="mt-1 max-h-40 overflow-auto font-mono text-[11px] text-slate-300">{{ JSON.stringify(bootstrapResult, null, 2) }}</pre>
        </div>
      </div>
    </section>
  </main>
</template>
