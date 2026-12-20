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
    id: 'R31-F56',
    title: 'Branded Custom-Domain Send & Receive Drop-Off Portals',
    endpoint: '/api/v2/tera_rj/branded-custom-domain-send-receive-drop-off-portals',
    samplePayload: {
      custom_domain: 'files.studio-alpha.example',
      brand_name: 'Studio Alpha',
      theme_id: 'r05-minimal',
      dns_verified: true,
      kyc_verified: true,
      auto_ssl_enabled: true,
      branded_email_from: 'transfers@studio-alpha.example',
      provisioning_seconds: 22,
    },
  },
  {
    id: 'R31-F57',
    title: 'Embedded Client Upload Widget & R26/R21 Ticket Attach',
    endpoint: '/api/v2/tera_rj/embedded-client-upload-widget-r26-r21-ticket-attach',
    samplePayload: {
      ticket_id: 'TICKET-2026-4091',
      ticket_system: 'r26',
      max_file_bytes: 5368709120,
      upload_size_bytes: 104857600,
      mime_type: 'video/mp4',
      embed_bundle_kb: 36,
    },
  },
  {
    id: 'R31-F58',
    title: 'Frame-Accurate Video/Audio Review & Timestamp Comments',
    endpoint: '/api/v2/tera_rj/frame-accurate-video-audio-review-timestamp-comments',
    samplePayload: {
      asset_id: 'asset_cut_v3',
      fps: 24,
      timestamp_seconds: 12.5,
      comment_text: 'Tighten color grade on transition frame.',
      viewer_id: 'client_director_01',
      codec_supported: true,
    },
  },
  {
    id: 'R31-F59',
    title: 'Pay-to-Download Digital Delivery & Stripe Checkout Gate',
    endpoint: '/api/v2/tera_rj/pay-to-download-digital-delivery-stripe-checkout-gate',
    samplePayload: {
      asset_key: 'masters/film-final-4k.mov',
      creator_stripe_account: 'acct_1234567890',
      price_cents: 4900,
      currency: 'usd',
      platform_fee_bps: 500,
      preview_watermark_id: 'wm_preview_001',
      unlock_latency_ms: 900,
    },
  },
  {
    id: 'R31-F60',
    title: 'Real-Time Recipient Download Receipts & Audit Heatmap',
    endpoint: '/api/v2/tera_rj/real-time-recipient-download-receipts-audit-heatmap',
    samplePayload: {
      transfer_id: 'tr_2026_991',
      recipient_email: 'legal@client.example',
      http_method: 'GET',
      client_ip: '203.0.113.42',
      user_agent: 'Mozilla/5.0',
      file_sha256: 'a'.repeat(64),
      region_code: 'IN',
      receipt_latency_ms: 420,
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
      <h1 class="text-2xl font-semibold">tera-rj Batch 12 Console (R31-F56 – R31-F60)</h1>
      <p class="text-sm text-gray-600">
        Authenticated CRUD workspace for custom-domain portals, embedded upload widgets, frame-accurate review comments, pay-to-download Stripe gates, and download audit receipts.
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
