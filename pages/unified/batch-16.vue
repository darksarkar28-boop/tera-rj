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
    id: 'R31-F76',
    title: 'Offline-Capable PWA Utility Suite (Local-First Tools)',
    endpoint: '/api/v2/tera_rj/offline-capable-pwa-utility-suite-local-first-tools',
    samplePayload: {
      sw_cache_version: 'v1.6.0-local',
      enabled_tools: ['exif-scrub', 'archive-peek', 'hash-verify'],
      wasm_cache_mb: 24,
      network_bytes_used: 0,
      boot_latency_ms: 280,
    },
  },
  {
    id: 'R31-F77',
    title: 'R43 PDF-Utility & R01 Export Seamless Handoff Bar',
    endpoint: '/api/v2/tera_rj/r43-pdf-utility-r01-export-seamless-handoff-bar',
    samplePayload: {
      target_service: 'R43',
      source_object_uri: 'r2://uploads/contract-draft.pdf',
      mime_type: 'application/pdf',
      ephemeral_ttl_sec: 300,
      target_online: true,
      handoff_latency_ms: 190,
    },
  },
  {
    id: 'R31-F78',
    title: 'Air-Gapped LAN Peer-to-Peer Drop Portal (mDNS/QR)',
    endpoint: '/api/v2/tera_rj/air-gapped-lan-peer-to-peer-drop-portal-mdns-qr',
    samplePayload: {
      mdns_hostname: 'studio-mac-01.local',
      peer_fingerprint: 'sha256:9f86d081884c7d65',
      internet_packets_sent: 0,
      throughput_mbps: 940,
      firewall_blocked: false,
    },
  },
  {
    id: 'R31-F79',
    title: 'Open-Weight AI Model Research & Commercial License Registry',
    endpoint: '/api/v2/tera_rj/open-weight-ai-model-research-commercial-license-registry',
    samplePayload: {
      model_id: 'birefnet-lite',
      weight_license: 'MIT',
      deployment_combo: 'balanced-l4',
      files_processed: 1000,
      vmaf_score: 95,
    },
  },
  {
    id: 'R31-F80',
    title: 'Autonomous Natural-Language AI Execution (terabox-hub-mcp)',
    endpoint: '/api/v2/tera_rj/autonomous-natural-language-ai-execution-terabox-hub-mcp',
    samplePayload: {
      prompt_intent: 'Strip backgrounds on 10 product stills and PairDrop bundle',
      batch_items: 10,
      ephemeral_r2_ttl_hours: 6,
      p2p_e2ee_required: true,
      hitl_approved: true,
      plan_steps: [
        { id: 's1', op: 'run_remove_bg_pipeline', depends_on: [] },
        { id: 's2', op: 'initiate_pairdrop_p2p', depends_on: ['s1'] },
      ],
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
      <h1 class="text-2xl font-semibold">tera-rj Batch 16 Console (R31-F76 – R31-F75)</h1>
      <p class="text-sm text-gray-600">
        Authenticated CRUD workspace for MCP file utility, R03 event triggers, AI smart-package summarizer, sovereign self-host kit, and automated egress-cost optimizer.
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
