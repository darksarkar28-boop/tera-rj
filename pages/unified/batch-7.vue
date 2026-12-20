<script setup lang="ts">
import { ref, computed } from 'vue'
import Card from '~/components/ui/Card.vue'
import Button from '~/components/ui/Button.vue'
import Badge from '~/components/ui/Badge.vue'
import Input from '~/components/ui/Input.vue'

type FeatureCode = 'R31-F31' | 'R31-F32' | 'R31-F33' | 'R31-F34' | 'R31-F35'
type AuthMode = 'api_key' | 'bearer'
type ListState = 'idle' | 'loading' | 'empty' | 'error' | 'degraded_fallback' | 'success'

interface FeatureSpec {
  code: FeatureCode
  shortLabel: string
  title: string
  endpoint: string
  eventType: string
}

interface PersistedStateRecord {
  id: string
  feature_id: string
  schema_version: string
  status: string
  version: number
  audit_checksum: string
  idempotency_key?: string
  degraded?: boolean
  payload: Record<string, unknown>
  created_at: string
  updated_at: string
  deleted_at?: string | null
}

interface ErrorEnvelope {
  code: string
  message: string
  retryable?: boolean
  trace_id?: string
  details?: Record<string, unknown>
}

interface ResponseTelemetry {
  method: string
  endpoint: string
  httpStatus: number | null
  auditChecksum: string
  version: number | null
  degraded: boolean
  eventType: string
  errorEnvelope: ErrorEnvelope | null
  rawBody: string
}

const FEATURES: FeatureSpec[] = [
  {
    code: 'R31-F31',
    shortLabel: 'Air-Gapped Helm',
    title: 'Air-Gapped Sovereign Docker & Helm Bundle',
    endpoint: '/api/v2/tera_rj/air-gapped-sovereign-docker-helm-bundle',
    eventType: 'com.aether.r31.air_gapped_sovereign_docker_helm_bundle.v1',
  },
  {
    code: 'R31-F32',
    shortLabel: 'Plugin Runtime',
    title: 'Sandboxed Plugin Marketplace & Hook Runtime',
    endpoint: '/api/v2/tera_rj/sandboxed-plugin-marketplace-hook-runtime',
    eventType: 'com.aether.r31.sandboxed_plugin_marketplace_hook_runtime.v1',
  },
  {
    code: 'R31-F33',
    shortLabel: 'i18n & Compliance',
    title: 'Full i18n, RTL & Regional Compliance Pack',
    endpoint: '/api/v2/tera_rj/full-i18n-rtl-regional-compliance-pack',
    eventType: 'com.aether.r31.full_i18n_rtl_regional_compliance_pack.v1',
  },
  {
    code: 'R31-F34',
    shortLabel: 'Offline PWA',
    title: 'Offline-First Responsive PWA & Push Alerts',
    endpoint: '/api/v2/tera_rj/offline-first-responsive-pwa-push-alerts',
    eventType: 'com.aether.r31.offline_first_responsive_pwa_push_alerts.v1',
  },
  {
    code: 'R31-F35',
    shortLabel: 'Domain Agent v2',
    title: 'Self-Optimizing Autonomous Domain Agent v2',
    endpoint: '/api/v2/tera_rj/self-optimizing-autonomous-domain-agent-v2',
    eventType: 'com.aether.r31.self_optimizing_autonomous_domain_agent_v2.v1',
  },
]

const DEFAULT_PAYLOADS: Record<FeatureCode, Record<string, unknown>> = {
  'R31-F31': {
    release_name: 'sovereign-prod-v1',
    helm_chart_version: '1.4.0',
    oci_images: ['registry.local/tera-rj:1.4.0'],
    air_gapped_mode: true,
    gitops_revision: 'rev-a1b2c3',
  },
  'R31-F32': {
    plugin_id: 'watermark-pro',
    version: '2.1.0',
    hook_event: 'post_resolve',
    requested_capabilities: ['read:metadata'],
    allowed_capabilities: ['read:metadata', 'emit:metric'],
    entrypoint_digest: 'sha256:abc12345',
  },
  'R31-F33': {
    locale: 'ar-SA',
    messages: { welcome: 'مرحبا بك في منصة Tera-RJ' },
    compliance_frameworks: ['GDPR', 'DPDP'],
    data_residency_region: 'me-central-1',
  },
  'R31-F34': {
    device_id: 'pixel-9-pro',
    storage_engine: 'opfs',
    last_sync_cursor: 10,
    pending_mutations: [
      {
        client_op_id: 'op-1',
        entity_type: 'bookmark',
        op: 'upsert',
        lamport_ts: 11,
      },
    ],
    lighthouse_pwa_score: 98,
  },
  'R31-F35': {
    goal: 'Optimize cache hit ratio',
    max_steps: 6,
    max_tokens: 8000,
    plan_nodes: [
      { id: 's1', action: 'inspect_metrics', depends_on: [] },
      { id: 's2', action: 'tune_ttl', depends_on: ['s1'] },
    ],
  },
}

function createIdempotencyKey(featureCode: FeatureCode): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `idem-${featureCode.toLowerCase()}-${randomPart}`
}

const selectedFeatureCode = ref<FeatureCode>('R31-F31')
const authMode = ref<AuthMode>('bearer')
const apiKeyValue = ref('')
const bearerTokenValue = ref('')
const idempotencyKey = ref(createIdempotencyKey('R31-F31'))
const simulatePoolDegraded = ref(false)
const createPayloadText = ref(JSON.stringify(DEFAULT_PAYLOADS['R31-F31'], null, 2))

const formValidationError = ref('')
const listState = ref<ListState>('idle')
const records = ref<PersistedStateRecord[]>([])
const degradedBannerMessage = ref('')
const listErrorEnvelope = ref<ErrorEnvelope | null>(null)

const isSubmittingCreate = ref(false)
const isLoadingList = ref(false)
const isSubmittingPatch = ref(false)
const deletingRecordId = ref<string | null>(null)

const editingRecordId = ref<string | null>(null)
const editExpectedVersion = ref('1')
const editPayloadText = ref('')
const editParseError = ref('')

const lastTelemetry = ref<ResponseTelemetry | null>(null)

const activeFeature = computed<FeatureSpec>(() => {
  return FEATURES.find((item) => item.code === selectedFeatureCode.value) ?? FEATURES[0]
})

const activeCredentialReady = computed<boolean>(() => {
  return authMode.value === 'api_key'
    ? apiKeyValue.value.trim().length > 0
    : bearerTokenValue.value.trim().length > 0
})

const listStateBadgeVariant = computed<'success' | 'warning' | 'error' | 'secondary'>(() => {
  switch (listState.value) {
    case 'success':
      return 'success'
    case 'degraded_fallback':
      return 'warning'
    case 'error':
      return 'error'
    default:
      return 'secondary'
  }
})

const listStateLabel = computed<string>(() => {
  switch (listState.value) {
    case 'loading':
      return 'Loading'
    case 'empty':
      return 'Empty'
    case 'error':
      return 'Error'
    case 'degraded_fallback':
      return 'Degraded Fallback'
    case 'success':
      return 'Success'
    default:
      return 'Idle'
  }
})

function buildRequestHeaders(includeIdempotency: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
  if (authMode.value === 'api_key' && apiKeyValue.value.trim()) {
    headers['x-api-key'] = apiKeyValue.value.trim()
  } else if (authMode.value === 'bearer' && bearerTokenValue.value.trim()) {
    headers.Authorization = `Bearer ${bearerTokenValue.value.trim()}`
  }
  if (includeIdempotency && idempotencyKey.value.trim()) {
    headers['Idempotency-Key'] = idempotencyKey.value.trim()
  }
  return headers
}

function extractErrorEnvelope(parsed: Record<string, unknown> | null, fallbackStatus: number): ErrorEnvelope | null {
  if (!parsed) return null
  const nested = parsed.error && typeof parsed.error === 'object'
    ? (parsed.error as Record<string, unknown>)
    : parsed
  const code = typeof nested.code === 'string'
    ? nested.code
    : typeof nested.error_code === 'string'
      ? nested.error_code
      : ''
  const message = typeof nested.message === 'string'
    ? nested.message
    : typeof nested.statusMessage === 'string'
      ? nested.statusMessage
      : ''
  if (!code && fallbackStatus < 400) return null
  return {
    code: code || `HTTP_${fallbackStatus}`,
    message: message || `Request failed with HTTP ${fallbackStatus}`,
    retryable: typeof nested.retryable === 'boolean' ? nested.retryable : undefined,
    trace_id: typeof nested.trace_id === 'string' ? nested.trace_id : undefined,
    details: nested.details && typeof nested.details === 'object'
      ? (nested.details as Record<string, unknown>)
      : undefined,
  }
}

function normalizeRecordList(parsed: Record<string, unknown> | null): PersistedStateRecord[] {
  if (!parsed) return []
  const candidate = parsed.items ?? parsed.records ?? parsed.data
  if (!Array.isArray(candidate)) return []
  return candidate.filter((item): item is PersistedStateRecord => {
    return Boolean(item && typeof item === 'object' && 'id' in item)
  })
}

function recordTelemetry(
  method: string,
  endpoint: string,
  httpStatus: number | null,
  parsed: Record<string, unknown> | null,
  rawText: string,
): void {
  const recordObj = (parsed?.record ?? parsed?.item ?? parsed?.data ?? parsed) as Record<string, unknown> | null
  const auditChecksum = typeof recordObj?.audit_checksum === 'string'
    ? recordObj.audit_checksum
    : typeof parsed?.audit_checksum === 'string'
      ? parsed.audit_checksum
      : ''
  const versionValue = typeof recordObj?.version === 'number'
    ? recordObj.version
    : typeof parsed?.version === 'number'
      ? parsed.version
      : null
  const errorEnvelope = httpStatus !== null && httpStatus >= 400
    ? extractErrorEnvelope(parsed, httpStatus)
    : extractErrorEnvelope(parsed, 200)
  const degraded = Boolean(
    parsed?.degraded === true ||
    parsed?.degraded_fallback === true ||
    recordObj?.degraded === true ||
    errorEnvelope?.code === 'OWN18_PROVIDER_UNAVAILABLE',
  )
  lastTelemetry.value = {
    method,
    endpoint,
    httpStatus,
    auditChecksum,
    version: versionValue,
    degraded,
    eventType: typeof parsed?.event_type === 'string' ? parsed.event_type : activeFeature.value.eventType,
    errorEnvelope,
    rawBody: rawText,
  }
}

async function parseJsonSafe(response: Response): Promise<{ parsed: Record<string, unknown> | null; rawText: string }> {
  const rawText = await response.text()
  if (!rawText) return { parsed: null, rawText: '' }
  try {
    const json = JSON.parse(rawText) as Record<string, unknown>
    return { parsed: json, rawText }
  } catch {
    return { parsed: null, rawText }
  }
}

function selectFeature(code: FeatureCode): void {
  selectedFeatureCode.value = code
  idempotencyKey.value = createIdempotencyKey(code)
  createPayloadText.value = JSON.stringify(DEFAULT_PAYLOADS[code], null, 2)
  formValidationError.value = ''
  editingRecordId.value = null
  editPayloadText.value = ''
  editParseError.value = ''
  records.value = []
  listState.value = 'idle'
  listErrorEnvelope.value = null
  degradedBannerMessage.value = ''
}

function resetDefaultPayload(): void {
  createPayloadText.value = JSON.stringify(DEFAULT_PAYLOADS[selectedFeatureCode.value], null, 2)
  formValidationError.value = ''
}

function regenerateIdempotencyKey(): void {
  idempotencyKey.value = createIdempotencyKey(activeFeature.value.code)
}

async function fetchRecords(): Promise<void> {
  isLoadingList.value = true
  listState.value = 'loading'
  listErrorEnvelope.value = null
  degradedBannerMessage.value = ''

  const params = new URLSearchParams()
  if (simulatePoolDegraded.value) {
    params.set('simulate_pool_degraded', 'true')
  }
  const queryString = params.toString()
  const targetUrl = queryString
    ? `${activeFeature.value.endpoint}?${queryString}`
    : activeFeature.value.endpoint

  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers: buildRequestHeaders(false),
    })
    const { parsed, rawText } = await parseJsonSafe(response)
    recordTelemetry('GET', targetUrl, response.status, parsed, rawText)

    const envelope = extractErrorEnvelope(parsed, response.status)
    const isDegraded = Boolean(
      parsed?.degraded === true ||
      parsed?.degraded_fallback === true ||
      envelope?.code === 'OWN18_PROVIDER_UNAVAILABLE',
    )

    if (!response.ok) {
      listErrorEnvelope.value = envelope ?? {
        code: `HTTP_${response.status}`,
        message: `GET failed with status ${response.status}`,
      }
      if (isDegraded) {
        records.value = normalizeRecordList(parsed)
        degradedBannerMessage.value = listErrorEnvelope.value.message
        listState.value = 'degraded_fallback'
      } else {
        listState.value = 'error'
      }
      return
    }

    const items = normalizeRecordList(parsed)
    records.value = items

    if (isDegraded) {
      degradedBannerMessage.value = typeof parsed?.fallback_reason === 'string'
        ? parsed.fallback_reason
        : 'Provider pool degraded; serving fallback state.'
      listState.value = 'degraded_fallback'
    } else if (items.length === 0) {
      listState.value = 'empty'
    } else {
      listState.value = 'success'
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Network error during GET request'
    listErrorEnvelope.value = { code: 'NETWORK_ERROR', message }
    listState.value = 'error'
    lastTelemetry.value = {
      method: 'GET',
      endpoint: targetUrl,
      httpStatus: null,
      auditChecksum: '',
      version: null,
      degraded: false,
      eventType: activeFeature.value.eventType,
      errorEnvelope: listErrorEnvelope.value,
      rawBody: message,
    }
  } finally {
    isLoadingList.value = false
  }
}

async function submitCreate(): Promise<void> {
  formValidationError.value = ''
  let parsedUserPayload: Record<string, unknown>
  try {
    const value = JSON.parse(createPayloadText.value) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      formValidationError.value = 'Create payload must be a JSON object.'
      return
    }
    parsedUserPayload = value as Record<string, unknown>
  } catch (err: unknown) {
    formValidationError.value = err instanceof Error ? err.message : 'Invalid JSON payload'
    return
  }

  const requestBody = {
    schema_version: 'internal.core.v1',
    feature_id: activeFeature.value.code,
    simulate_pool_degraded: simulatePoolDegraded.value,
    ...parsedUserPayload,
  }

  isSubmittingCreate.value = true
  try {
    const response = await fetch(activeFeature.value.endpoint, {
      method: 'POST',
      headers: buildRequestHeaders(true),
      body: JSON.stringify(requestBody),
    })
    const { parsed, rawText } = await parseJsonSafe(response)
    recordTelemetry('POST', activeFeature.value.endpoint, response.status, parsed, rawText)

    if (response.ok) {
      idempotencyKey.value = createIdempotencyKey(activeFeature.value.code)
      await fetchRecords()
    } else if (lastTelemetry.value?.errorEnvelope?.code === 'OWN18_PROVIDER_UNAVAILABLE') {
      degradedBannerMessage.value = lastTelemetry.value.errorEnvelope.message
      listState.value = 'degraded_fallback'
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Network error during POST request'
    lastTelemetry.value = {
      method: 'POST',
      endpoint: activeFeature.value.endpoint,
      httpStatus: null,
      auditChecksum: '',
      version: null,
      degraded: false,
      eventType: activeFeature.value.eventType,
      errorEnvelope: { code: 'NETWORK_ERROR', message },
      rawBody: message,
    }
  } finally {
    isSubmittingCreate.value = false
  }
}

function openEditRecord(record: PersistedStateRecord): void {
  editingRecordId.value = record.id
  editExpectedVersion.value = String(record.version)
  editPayloadText.value = JSON.stringify(record.payload ?? {}, null, 2)
  editParseError.value = ''
}

function cancelEdit(): void {
  editingRecordId.value = null
  editPayloadText.value = ''
  editParseError.value = ''
}

async function submitPatch(): Promise<void> {
  if (!editingRecordId.value) return
  editParseError.value = ''

  let parsedPatchPayload: Record<string, unknown>
  try {
    const value = JSON.parse(editPayloadText.value) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      editParseError.value = 'Patch payload must be a JSON object.'
      return
    }
    parsedPatchPayload = value as Record<string, unknown>
  } catch (err: unknown) {
    editParseError.value = err instanceof Error ? err.message : 'Invalid JSON patch payload'
    return
  }

  const parsedVersion = Number.parseInt(editExpectedVersion.value, 10)
  if (!Number.isFinite(parsedVersion) || parsedVersion < 1) {
    editParseError.value = 'expected_version must be a positive integer'
    return
  }

  const targetUrl = `${activeFeature.value.endpoint}?id=${encodeURIComponent(editingRecordId.value)}`
  const patchBody = {
    id: editingRecordId.value,
    schema_version: 'internal.core.v1',
    feature_id: activeFeature.value.code,
    expected_version: parsedVersion,
    simulate_pool_degraded: simulatePoolDegraded.value,
    payload: parsedPatchPayload,
  }

  isSubmittingPatch.value = true
  try {
    const response = await fetch(targetUrl, {
      method: 'PATCH',
      headers: buildRequestHeaders(true),
      body: JSON.stringify(patchBody),
    })
    const { parsed, rawText } = await parseJsonSafe(response)
    recordTelemetry('PATCH', targetUrl, response.status, parsed, rawText)

    if (response.ok) {
      idempotencyKey.value = createIdempotencyKey(activeFeature.value.code)
      editingRecordId.value = null
      await fetchRecords()
    } else if (lastTelemetry.value?.errorEnvelope?.code === 'OWN18_PROVIDER_UNAVAILABLE') {
      degradedBannerMessage.value = lastTelemetry.value.errorEnvelope.message
      listState.value = 'degraded_fallback'
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Network error during PATCH request'
    lastTelemetry.value = {
      method: 'PATCH',
      endpoint: targetUrl,
      httpStatus: null,
      auditChecksum: '',
      version: null,
      degraded: false,
      eventType: activeFeature.value.eventType,
      errorEnvelope: { code: 'NETWORK_ERROR', message },
      rawBody: message,
    }
  } finally {
    isSubmittingPatch.value = false
  }
}

async function submitSoftDelete(record: PersistedStateRecord): Promise<void> {
  deletingRecordId.value = record.id
  const targetUrl = `${activeFeature.value.endpoint}?id=${encodeURIComponent(record.id)}&expected_version=${record.version}`

  try {
    const response = await fetch(targetUrl, {
      method: 'DELETE',
      headers: buildRequestHeaders(true),
      body: JSON.stringify({
        id: record.id,
        expected_version: record.version,
        feature_id: activeFeature.value.code,
      }),
    })
    const { parsed, rawText } = await parseJsonSafe(response)
    recordTelemetry('DELETE', targetUrl, response.status, parsed, rawText)

    if (response.ok) {
      idempotencyKey.value = createIdempotencyKey(activeFeature.value.code)
      if (editingRecordId.value === record.id) {
        editingRecordId.value = null
      }
      await fetchRecords()
    } else if (lastTelemetry.value?.errorEnvelope?.code === 'OWN18_PROVIDER_UNAVAILABLE') {
      degradedBannerMessage.value = lastTelemetry.value.errorEnvelope.message
      listState.value = 'degraded_fallback'
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Network error during DELETE request'
    lastTelemetry.value = {
      method: 'DELETE',
      endpoint: targetUrl,
      httpStatus: null,
      auditChecksum: '',
      version: null,
      degraded: false,
      eventType: activeFeature.value.eventType,
      errorEnvelope: { code: 'NETWORK_ERROR', message },
      rawBody: message,
    }
  } finally {
    deletingRecordId.value = null
  }
}
</script>

<template>
  <div class="space-y-6 pb-12 w-full">
    <header class="space-y-2">
      <nav aria-label="Breadcrumb" class="font-mono text-xs text-[var(--text-tertiary)] flex items-center gap-2">
        <span>Dashboard</span>
        <span>/</span>
        <span>Developer</span>
        <span>/</span>
        <span class="text-[var(--text-primary)]">Batch 7 Unified Console</span>
      </nav>
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Batch 7 Unified CRUD Console (R31-F31 to R31-F35)
          </h1>
          <p class="text-sm text-[var(--text-secondary)]">
            Authenticated CRUD operations with idempotency, optimistic locking, and degraded-pool inspection.
          </p>
        </div>
        <Badge variant="outline" size="default">
          {{ activeFeature.code }}
        </Badge>
      </div>
    </header>

    <div
      role="tablist"
      aria-label="Batch 7 Feature Selector"
      class="flex flex-wrap items-center gap-2"
    >
      <Button
        v-for="feature in FEATURES"
        :id="`batch7-tab-${feature.code.toLowerCase()}`"
        :key="feature.code"
        role="tab"
        :aria-selected="selectedFeatureCode === feature.code"
        :variant="selectedFeatureCode === feature.code ? 'primary' : 'secondary'"
        size="sm"
        @click="selectFeature(feature.code)"
      >
        {{ feature.code }} {{ feature.shortLabel }}
      </Button>
    </div>

    <Card id="batch7-auth-card" :hoverable="false">
      <div class="space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 class="text-sm font-semibold text-[var(--text-primary)]">
              Authenticated Credential Bar
            </h2>
            <p class="text-xs text-[var(--text-secondary)]">
              Provide a Bearer token or API key at runtime. Credentials are never hardcoded.
            </p>
          </div>
          <div class="flex items-center gap-2">
            <Button
              id="batch7-auth-mode-bearer"
              :variant="authMode === 'bearer' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'bearer'"
            >
              Bearer Token
            </Button>
            <Button
              id="batch7-auth-mode-apikey"
              :variant="authMode === 'api_key' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'api_key'"
            >
              x-api-key
            </Button>
            <Badge :variant="activeCredentialReady ? 'success' : 'warning'">
              {{ activeCredentialReady ? 'Credential Set' : 'Missing Credential' }}
            </Badge>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div v-if="authMode === 'bearer'" class="space-y-1.5">
            <label for="batch7-input-bearer" class="block text-xs font-medium text-[var(--text-secondary)]">
              Authorization Bearer Token
            </label>
            <Input
              id="batch7-input-bearer"
              v-model="bearerTokenValue"
              type="password"
              placeholder="Enter Bearer token"
            />
          </div>

          <div v-else class="space-y-1.5">
            <label for="batch7-input-apikey" class="block text-xs font-medium text-[var(--text-secondary)]">
              x-api-key Header
            </label>
            <Input
              id="batch7-input-apikey"
              v-model="apiKeyValue"
              type="password"
              placeholder="Enter x-api-key credential"
            />
          </div>

          <div class="space-y-1.5">
            <span class="block text-xs font-medium text-[var(--text-secondary)]">
              Active Endpoint &amp; Event Contract
            </span>
            <div class="h-10 px-3 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] flex items-center justify-between gap-2 font-mono text-xs text-[var(--text-primary)] overflow-x-auto">
              <span class="truncate">{{ activeFeature.endpoint }}</span>
              <Badge variant="neutral" size="sm">{{ activeFeature.eventType }}</Badge>
            </div>
          </div>
        </div>
      </div>
    </Card>

    <div class="grid grid-cols-1 xl:grid-cols-12 gap-6">
      <Card id="batch7-create-card" :hoverable="false" class="xl:col-span-5">
        <div class="space-y-4">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-base font-semibold text-[var(--text-primary)]">
                Create Record (POST)
              </h2>
              <p class="text-xs text-[var(--text-secondary)]">
                {{ activeFeature.title }}
              </p>
            </div>
            <Badge variant="outline" size="sm">internal.core.v1</Badge>
          </div>

          <div class="space-y-1.5">
            <label for="batch7-input-idempotency" class="block text-xs font-medium text-[var(--text-secondary)]">
              Idempotency-Key Header
            </label>
            <div class="flex items-center gap-2">
              <Input
                id="batch7-input-idempotency"
                v-model="idempotencyKey"
                type="text"
                placeholder="Auto-generated Idempotency-Key"
              />
              <Button
                id="batch7-btn-regen-idem"
                variant="secondary"
                size="sm"
                @click="regenerateIdempotencyKey"
              >
                Regenerate
              </Button>
            </div>
          </div>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label for="batch7-textarea-create-payload" class="block text-xs font-medium text-[var(--text-secondary)]">
                Request JSON Payload
              </label>
              <Button
                id="batch7-btn-reset-payload"
                variant="ghost"
                size="sm"
                @click="resetDefaultPayload"
              >
                Reset Default
              </Button>
            </div>
            <textarea
              id="batch7-textarea-create-payload"
              v-model="createPayloadText"
              rows="12"
              spellcheck="false"
              class="w-full p-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[#1447E6]"
            />
          </div>

          <div class="flex items-center justify-between gap-3 py-1">
            <label for="batch7-toggle-degraded" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="batch7-toggle-degraded"
                v-model="simulatePoolDegraded"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>simulate_pool_degraded</span>
            </label>
            <Badge :variant="simulatePoolDegraded ? 'warning' : 'secondary'" size="sm">
              {{ simulatePoolDegraded ? 'Degraded Mode On' : 'Normal Pool' }}
            </Badge>
          </div>

          <p v-if="formValidationError" class="text-xs text-red-500 font-mono">
            {{ formValidationError }}
          </p>

          <div class="flex items-center gap-2 pt-1">
            <Button
              id="batch7-btn-submit-post"
              variant="primary"
              :loading="isSubmittingCreate"
              @click="submitCreate"
            >
              Execute POST Create
            </Button>
            <Button
              id="batch7-btn-refresh-get"
              variant="secondary"
              :loading="isLoadingList"
              @click="fetchRecords"
            >
              Refresh GET List
            </Button>
          </div>
        </div>
      </Card>

      <Card id="batch7-list-card" :hoverable="false" class="xl:col-span-7">
        <div class="space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h2 class="text-base font-semibold text-[var(--text-primary)]">
                Persisted State Records (GET / PATCH / DELETE)
              </h2>
              <p class="text-xs text-[var(--text-secondary)]">
                Showing live records for {{ activeFeature.code }}.
              </p>
            </div>
            <div class="flex items-center gap-2">
              <Badge :variant="listStateBadgeVariant">
                {{ listStateLabel }}
              </Badge>
              <Button
                id="batch7-btn-list-reload"
                variant="outline"
                size="sm"
                :loading="isLoadingList"
                @click="fetchRecords"
              >
                Reload
              </Button>
            </div>
          </div>

          <div
            v-if="listState === 'degraded_fallback'"
            id="batch7-degraded-banner"
            class="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 space-y-1"
          >
            <p class="font-semibold">Degraded Fallback Active (OWN18_PROVIDER_UNAVAILABLE)</p>
            <p>{{ degradedBannerMessage || 'Upstream provider pool degraded; showing fallback records.' }}</p>
          </div>

          <div
            v-if="listState === 'loading'"
            id="batch7-state-loading"
            class="py-10 text-center text-sm text-[var(--text-secondary)]"
          >
            Loading records from {{ activeFeature.endpoint }}...
          </div>

          <div
            v-else-if="listState === 'error' && listErrorEnvelope"
            id="batch7-state-error"
            class="p-4 rounded-lg border border-red-500/30 bg-red-500/10 space-y-1 text-xs"
          >
            <p class="font-semibold text-red-600 dark:text-red-400">
              {{ listErrorEnvelope.code }}
            </p>
            <p class="text-[var(--text-primary)]">
              {{ listErrorEnvelope.message }}
            </p>
            <p v-if="listErrorEnvelope.trace_id" class="font-mono text-[var(--text-tertiary)]">
              trace_id: {{ listErrorEnvelope.trace_id }}
            </p>
          </div>

          <div
            v-else-if="listState === 'empty' || (listState === 'idle' && records.length === 0)"
            id="batch7-state-empty"
            class="py-10 text-center space-y-2"
          >
            <p class="text-sm font-medium text-[var(--text-primary)]">
              {{ listState === 'idle' ? 'Click Reload or Execute POST to query live records.' : 'No active records found for this feature.' }}
            </p>
            <p class="text-xs text-[var(--text-tertiary)]">
              Endpoint: {{ activeFeature.endpoint }}
            </p>
          </div>

          <div v-else class="overflow-x-auto">
            <table class="w-full text-left border-collapse text-xs">
              <thead>
                <tr class="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                  <th class="py-2 pr-3 font-medium">ID</th>
                  <th class="py-2 pr-3 font-medium">Status</th>
                  <th class="py-2 pr-3 font-medium">Version</th>
                  <th class="py-2 pr-3 font-medium">Audit Checksum</th>
                  <th class="py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="record in records"
                  :key="record.id"
                  class="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-card-hover)] transition-colors"
                >
                  <td class="py-2.5 pr-3 font-mono text-[var(--text-primary)]">
                    {{ record.id }}
                  </td>
                  <td class="py-2.5 pr-3">
                    <Badge
                      :variant="record.deleted_at ? 'error' : record.degraded ? 'warning' : 'success'"
                      size="sm"
                    >
                      {{ record.deleted_at ? 'soft_deleted' : record.status }}
                    </Badge>
                  </td>
                  <td class="py-2.5 pr-3 font-mono text-[var(--text-primary)]">
                    v{{ record.version }}
                  </td>
                  <td class="py-2.5 pr-3 font-mono text-[var(--text-secondary)] max-w-[180px] truncate">
                    {{ record.audit_checksum }}
                  </td>
                  <td class="py-2.5 text-right whitespace-nowrap space-x-1.5">
                    <Button
                      :id="`batch7-btn-edit-${record.id}`"
                      variant="secondary"
                      size="sm"
                      @click="openEditRecord(record)"
                    >
                      PATCH
                    </Button>
                    <Button
                      :id="`batch7-btn-delete-${record.id}`"
                      variant="destructive"
                      size="sm"
                      :loading="deletingRecordId === record.id"
                      @click="submitSoftDelete(record)"
                    >
                      Soft Delete
                    </Button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div
            v-if="editingRecordId"
            id="batch7-patch-panel"
            class="mt-4 p-4 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] space-y-3"
          >
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-[var(--text-primary)]">
                Optimistic-Locked Update (PATCH): <span class="font-mono">{{ editingRecordId }}</span>
              </h3>
              <Button id="batch7-btn-cancel-patch" variant="ghost" size="sm" @click="cancelEdit">
                Cancel
              </Button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="space-y-1">
                <label for="batch7-input-expected-version" class="block text-xs text-[var(--text-secondary)]">
                  expected_version
                </label>
                <Input
                  id="batch7-input-expected-version"
                  v-model="editExpectedVersion"
                  type="number"
                  size="sm"
                />
              </div>
              <div class="sm:col-span-2 flex items-end justify-end gap-2">
                <Button
                  id="batch7-btn-submit-patch"
                  variant="primary"
                  size="sm"
                  :loading="isSubmittingPatch"
                  @click="submitPatch"
                >
                  Apply PATCH
                </Button>
              </div>
            </div>

            <textarea
              id="batch7-textarea-patch-payload"
              v-model="editPayloadText"
              rows="6"
              spellcheck="false"
              class="w-full p-2.5 rounded-lg bg-[var(--bg-card)] border border-[var(--border-card)] text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[#1447E6]"
            />
            <p v-if="editParseError" class="text-xs text-red-500 font-mono">
              {{ editParseError }}
            </p>
          </div>
        </div>
      </Card>
    </div>

    <Card id="batch7-telemetry-card" :hoverable="false">
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--text-primary)]">
            Last Response Telemetry &amp; Error Envelope
          </h2>
          <div v-if="lastTelemetry" class="flex flex-wrap items-center gap-2">
            <Badge variant="outline" size="sm">{{ lastTelemetry.method }}</Badge>
            <Badge
              :variant="lastTelemetry.httpStatus && lastTelemetry.httpStatus < 400 ? 'success' : 'error'"
              size="sm"
            >
              HTTP {{ lastTelemetry.httpStatus ?? 'ERR' }}
            </Badge>
            <Badge v-if="lastTelemetry.version !== null" variant="secondary" size="sm">
              version: {{ lastTelemetry.version }}
            </Badge>
            <Badge v-if="lastTelemetry.degraded" variant="warning" size="sm">
              degraded
            </Badge>
          </div>
        </div>

        <div v-if="!lastTelemetry" class="text-xs text-[var(--text-tertiary)]">
          No requests executed yet. Run GET, POST, PATCH, or DELETE to inspect live headers and envelopes.
        </div>

        <div v-else class="space-y-3">
          <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div class="p-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
              <span class="block text-[var(--text-tertiary)]">audit_checksum</span>
              <span class="font-mono text-[var(--text-primary)] break-all">
                {{ lastTelemetry.auditChecksum || 'n/a' }}
              </span>
            </div>
            <div class="p-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
              <span class="block text-[var(--text-tertiary)]">version</span>
              <span class="font-mono text-[var(--text-primary)]">
                {{ lastTelemetry.version !== null ? lastTelemetry.version : 'n/a' }}
              </span>
            </div>
            <div class="p-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
              <span class="block text-[var(--text-tertiary)]">CloudEvent Type</span>
              <span class="font-mono text-[var(--text-primary)] break-all">
                {{ lastTelemetry.eventType }}
              </span>
            </div>
          </div>

          <div
            v-if="lastTelemetry.errorEnvelope"
            class="p-3 rounded-lg border border-red-500/30 bg-red-500/10 text-xs space-y-1"
          >
            <p class="font-semibold text-red-600 dark:text-red-400">
              Error Envelope: {{ lastTelemetry.errorEnvelope.code }}
            </p>
            <p class="text-[var(--text-primary)]">
              {{ lastTelemetry.errorEnvelope.message }}
            </p>
          </div>

          <pre class="p-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs text-[var(--text-secondary)] overflow-x-auto max-h-64">{{ lastTelemetry.rawBody }}</pre>
        </div>
      </div>
    </Card>
  </div>
</template>
