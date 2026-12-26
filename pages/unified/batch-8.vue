<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import Button from '~/components/ui/Button.vue'
import Input from '~/components/ui/Input.vue'
import Card from '~/components/ui/Card.vue'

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
      federation_grant_secret: '',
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

const available = FEATURES.filter(feature => Object.hasOwn(useAppConfig().r31Endpoints, feature.endpoint))
const activeKey = ref<FeatureKey>(available[0]?.key ?? 'f36')
const apiKey = ref('')
const bearerToken = ref('')
const idempotencyKey = ref(`idem-b8-${Date.now()}`)
const payloadText = ref(JSON.stringify((available[0] ?? FEATURES[0]).defaultPayload, null, 2))
const records = ref<BatchRecord[]>([])
interface Snapshot {
  can_write_preferences: boolean
  tenant_id: string
  actor_id: string
  roles: string[]
  version: number
  routes: string[]
  prefs: { high_contrast: boolean; home_route: string }
}
const bootstrapResult = ref<Snapshot | null>(null)
const home = ref('/')
const contrast = ref(false)
let controller: AbortController | undefined
function disconnect() {
  apiKey.value = ''
  bearerToken.value = ''
  discardAccount()
  statusBanner.value = 'success'
  statusDetail.value = 'Workspace cleared on this page. Stored sessions and keys remain active.'
}
function discardAccount() {
  controller?.abort()
  controller = undefined
  bootstrapResult.value = null
  home.value = '/'
  contrast.value = false
  records.value = []
  selectFeature(activeKey.value)
  loading.value = false
}
watch([apiKey, bearerToken], discardAccount, { flush: 'sync' })
onBeforeUnmount(() => controller?.abort())
const loading = ref(false)
const errorMessage = ref('')
const statusBanner = ref<'idle' | 'success' | 'degraded' | 'error'>('idle')
const statusDetail = ref('')

const activeFeature = computed(() => FEATURES.find((f) => f.key === activeKey.value) ?? FEATURES[0])

function selectFeature(key: FeatureKey) {
  records.value = []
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
  if (apiKey.value.trim() && bearerToken.value.trim()) throw new Error('Use one credential at a time.')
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

function beginRequest() {
  controller?.abort()
  controller = new AbortController()
  return controller
}

async function loadRecords() {
  const request = beginRequest()
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch(activeFeature.value.endpoint, {
      signal: request.signal,
      method: 'GET',
      headers: buildAuthHeaders(false),
    })
    const data = (await res.json()) as { ok?: boolean; records?: BatchRecord[]; error?: { message?: string } }
    if (request.signal.aborted) return
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = data.error?.message ?? `Request failed (${res.status})`
      return
    }
    records.value = data.records ?? []
    statusBanner.value = 'success'
    statusDetail.value = `Loaded ${records.value.length} record(s) for ${activeFeature.value.code}`
  } catch (err) {
    if (request.signal.aborted) return
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Network error'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}

async function createRecord() {
  const request = beginRequest()
  loading.value = true
  errorMessage.value = ''
  try {
    const parsed = JSON.parse(payloadText.value) as Record<string, unknown>
    const res = await fetch(activeFeature.value.endpoint, {
      signal: request.signal,
      method: 'POST',
      headers: buildAuthHeaders(true),
      body: JSON.stringify(parsed),
    })
    const data = (await res.json()) as {
      ok?: boolean
      record?: BatchRecord
      error?: { message?: string; code?: string }
    }
    if (request.signal.aborted) return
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
    if (request.signal.aborted) return
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Invalid JSON payload'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}

async function deleteRecord(id: string) {
  const request = beginRequest()
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await fetch(`${activeFeature.value.endpoint}?id=${encodeURIComponent(id)}`, {
      signal: request.signal,
      method: 'DELETE',
      headers: buildAuthHeaders(false),
    })
    const data = (await res.json()) as { ok?: boolean; error?: { message?: string } }
    if (request.signal.aborted) return
    if (!res.ok || !data.ok) {
      statusBanner.value = 'error'
      errorMessage.value = data.error?.message ?? `Delete failed (${res.status})`
      return
    }
    statusBanner.value = 'success'
    statusDetail.value = `Soft-deleted ${id}`
    await loadRecords()
  } catch (err) {
    if (request.signal.aborted) return
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Delete network error'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}

async function fetchWebBootstrap(save = false) {
  const previous = bootstrapResult.value
  if (save && !previous?.can_write_preferences) return
  const request = beginRequest()
  loading.value = true
  errorMessage.value = ''
  statusBanner.value = 'idle'
  bootstrapResult.value = null
  try {
    const res = await fetch(save ? '/api/v2/session/preferences' : '/api/v2/session/bootstrap', {
      method: save ? 'PATCH' : 'GET',
      headers: buildAuthHeaders(false),
      signal: request.signal,
      cache: 'no-store',
      body: save ? JSON.stringify({ expected_version: previous?.version, home_route: home.value, high_contrast: contrast.value }) : undefined,
    })
    const data = await res.json()
    if (request.signal.aborted) return
    if (!res.ok || data?.ok !== true) throw new Error(data?.error?.message || `Session request failed (${res.status})`)
    const snapshot: Snapshot = data.bootstrap
    if (!snapshot?.tenant_id || typeof snapshot.can_write_preferences !== 'boolean' || !snapshot.actor_id || !Array.isArray(snapshot.roles) ||
        !Number.isSafeInteger(snapshot.version) || !Array.isArray(snapshot.routes) ||
        !snapshot.routes.every(route => typeof route === 'string' && /^\/[a-z0-9/-]*$/.test(route) && !route.includes('//')) ||
        !snapshot.routes.includes(snapshot.prefs?.home_route) || typeof snapshot.prefs?.high_contrast !== 'boolean') {
      throw new Error('Invalid session response. Reload before making changes.')
    }
    home.value = snapshot.prefs.home_route
    contrast.value = snapshot.prefs.high_contrast
    bootstrapResult.value = snapshot
    statusBanner.value = 'success'
    statusDetail.value = save ? 'Preferences saved.' : 'Workspace connected.'
  } catch (err) {
    if (request.signal.aborted) return
    statusBanner.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : 'Could not connect to the workspace.'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}
</script>

<template>
  <main class="w-full space-y-6 pb-12 text-[var(--text-primary)]">
    <header class="space-y-1">
      <h1 class="text-2xl font-bold tracking-tight">Workspace settings</h1>
      <p class="text-sm text-[var(--text-secondary)]">
        Enter one credential to edit preferences. A browser session provides read-only access.
      </p>
    </header>

    <Card :hoverable="false">
      <form class="space-y-4" @submit.prevent="fetchWebBootstrap()">
        <div class="grid gap-4 md:grid-cols-2">
          <label class="space-y-2 text-sm" for="workspace-api-key">
            <span>API key</span>
            <Input id="workspace-api-key" v-model="apiKey" type="password" autocomplete="off" />
          </label>
          <label class="space-y-2 text-sm" for="workspace-session">
            <span>Session bearer token</span>
            <Input id="workspace-session" v-model="bearerToken" type="password" autocomplete="off" />
          </label>
          <label v-if="available.length" for="workspace-replay" class="space-y-2 text-sm">
            <span>Idempotency key</span>
            <Input id="workspace-replay" v-model="idempotencyKey" />
          </label>
        </div>
        <div class="flex flex-wrap gap-3">
          <Button id="workspace-load" type="submit" :loading="loading">Load workspace</Button>
          <Button
            v-if="apiKey || bearerToken || bootstrapResult || loading"
            id="workspace-disconnect"
            variant="secondary"
            @click="disconnect"
          >
            Disconnect
          </Button>
        </div>
      </form>
    </Card>

    <nav v-if="available.length" class="flex flex-wrap gap-2" aria-label="Batch 8 features">
      <Button
        v-for="feat in available"
        :id="'workspace-' + feat.key"
        :key="feat.key"
        :disabled="loading"
        :variant="activeKey === feat.key ? 'primary' : 'secondary'"
        @click="selectFeature(feat.key)"
      >
        {{ feat.code }}
      </Button>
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

    <Card v-if="bootstrapResult" :hoverable="false" :class="{ '!bg-black !text-white !border-white': contrast }">
      <form class="space-y-4" @submit.prevent="fetchWebBootstrap(true)">
        <h2 class="break-words text-lg font-semibold">
          {{ bootstrapResult.tenant_id }} / {{ bootstrapResult.actor_id }}
        </h2>
        <p>{{ bootstrapResult.roles.join(', ') }} · Revision {{ bootstrapResult.version }}</p>
        <label class="flex flex-col gap-2" for="workspace-home">
          Home page
          <select
            id="workspace-home"
            v-model="home"
            :disabled="!bootstrapResult.can_write_preferences"
            class="rounded-lg border border-current bg-[var(--bg-input)] p-3 text-[var(--text-primary)]"
          >
            <option v-for="route in bootstrapResult.routes" :key="route" :value="route">
              {{ route }}
            </option>
          </select>
        </label>
        <label class="flex items-center gap-2" for="workspace-contrast">
          <input id="workspace-contrast" v-model="contrast" :disabled="!bootstrapResult.can_write_preferences" type="checkbox">
          High contrast on this panel
        </label>
        <div class="flex flex-wrap items-center gap-4">
          <Button v-if="bootstrapResult.can_write_preferences" id="workspace-save" type="submit">Save preferences</Button>
          <span v-else>Read-only access</span>
          <NuxtLink class="underline" :to="bootstrapResult.prefs.home_route">Open saved home page</NuxtLink>
        </div>
      </form>
    </Card>
    <section v-if="available.length" class="grid gap-6 lg:grid-cols-2">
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

      </div>
    </section>
  </main>
</template>
