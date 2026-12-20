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
    id: 'R31-F66',
    title: 'Pre-Share Malware, Phishing & CSAM PhotoDNA/Hash Guard',
    endpoint: '/api/v2/tera_rj/pre-share-malware-phishing-csam-photodna-hash-guard',
    samplePayload: {
      object_key: 'uploads/client-brief.pdf',
      content_sha256: 'c'.repeat(64),
      e2ee_opaque: false,
      threat_matched: false,
      scan_latency_ms: 120,
    },
  },
  {
    id: 'R31-F67',
    title: 'Strict Anti-Abuse, ToS Domain Policy & DRM-Bypass Blocker',
    endpoint: '/api/v2/tera_rj/strict-anti-abuse-tos-domain-policy-drm-bypass-blocker',
    samplePayload: {
      source_domain: 'cdn.verified-studio.example',
      drm_protected_detected: false,
      piracy_signature_detected: false,
      verified_domain_allowlisted: true,
    },
  },
  {
    id: 'R31-F68',
    title: 'Enterprise SAML/OIDC, SCIM & R22 Transfer Policies',
    endpoint: '/api/v2/tera_rj/enterprise-saml-oidc-scim-r22-transfer-policies',
    samplePayload: {
      org_domain: 'acme-corp.example',
      auth_protocol: 'oidc',
      sso_only_org_mode: true,
      scim_synced: true,
      allowed_recipient_domains: ['acme-corp.example', 'partner.example'],
      recipient_domain: 'partner.example',
    },
  },
  {
    id: 'R31-F69',
    title: 'Immutable SIEM Audit Stream & GDPR/DPDP Auto-Purge',
    endpoint: '/api/v2/tera_rj/immutable-siem-audit-stream-gdpr-dpdp-auto-purge',
    samplePayload: {
      transfer_id: 'tr_eu_2026_88',
      regime: 'GDPR',
      ttl_hours: 72,
      object_sha256: 'd'.repeat(64),
      r2_delete_lag_detected: false,
      siem_sink: 'r07-worm-siem',
    },
  },
  {
    id: 'R31-F70',
    title: 'High-Throughput Rust-Edge Transfer & Utility REST API',
    endpoint: '/api/v2/tera_rj/high-throughput-rust-edge-transfer-utility-rest-api',
    samplePayload: {
      api_key_scope: 'transfer:write',
      object_key: 'datasets/release-v4.tar.zst',
      requested_egress_gb: 25,
      used_egress_gb: 100,
      egress_cap_gb: 1000,
      presign_latency_ms: 9,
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
      <h1 class="text-2xl font-semibold">tera-rj Batch 14 Console (R31-F66 – R31-F70)</h1>
      <p class="text-sm text-gray-600">
        Authenticated CRUD workspace for malware/CSAM hash guard, DRM/ToS blocker, enterprise SSO/R22 policies, SIEM GDPR/DPDP auto-purge, and Rust-Edge transfer REST API.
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
