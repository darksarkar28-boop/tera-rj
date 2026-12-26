<script setup lang="ts">
import { ref, computed } from 'vue'
import Card from '~/components/ui/Card.vue'
import Button from '~/components/ui/Button.vue'
import Badge from '~/components/ui/Badge.vue'
import Input from '~/components/ui/Input.vue'

type FeatureCode = 'R31-F21' | 'R31-F22' | 'R31-F23' | 'R31-F24' | 'R31-F25'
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
    code: 'R31-F21',
    shortLabel: 'Edge Caching',
    title: 'Edge Caching, Streaming & Latency Optimization',
    endpoint: '/api/v2/tera_rj/edge-caching-streaming-latency-optimization',
    eventType: 'com.aether.r31.edge_caching_streaming_latency_optimization.v1',
  },
  {
    code: 'R31-F22',
    shortLabel: 'CRDT Presence',
    title: 'R11 CRDT Multiplayer Co-Editing & Presence',
    endpoint: '/api/v2/tera_rj/r11-crdt-multiplayer-co-editing-presence',
    eventType: 'com.aether.r31.r11_crdt_multiplayer_co_editing_presence.v1',
  },
  {
    code: 'R31-F23',
    shortLabel: 'Analytics',
    title: 'R37 Embedded Analytics & Executive Dashboards',
    endpoint: '/api/v2/tera_rj/r37-embedded-analytics-executive-dashboards',
    eventType: 'com.aether.r31.r37_embedded_analytics_executive_dashboards.v1',
  },
  {
    code: 'R31-F24',
    shortLabel: 'PDF Export',
    title: 'R01 Deterministic PDF & Branded Report Export',
    endpoint: '/api/v2/tera_rj/r01-deterministic-pdf-branded-report-export',
    eventType: 'com.aether.r31.r01_deterministic_pdf_branded_report_export.v1',
  },
  {
    code: 'R31-F25',
    shortLabel: 'Feature Flags',
    title: 'R16 Feature Flags & Controlled Rollout SDK',
    endpoint: '/api/v2/tera_rj/r16-feature-flags-controlled-rollout-sdk',
    eventType: 'com.aether.r31.r16_feature_flags_controlled_rollout_sdk.v1',
  },
]

function createIdempotencyKey(featureCode: FeatureCode): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `idem-${featureCode.toLowerCase()}-${randomPart}`
}

const selectedFeatureCode = ref<FeatureCode>('R31-F21')
const authMode = ref<AuthMode>('api_key')
const apiKeyValue = ref('')
const bearerTokenValue = ref('')
const idempotencyKey = ref(createIdempotencyKey('R31-F21'))
const simulatePoolDegraded = ref(false)

const f21CacheStrategy = ref<'stale_while_revalidate' | 'edge_ttl' | 'bypass'>('stale_while_revalidate')
const f21EdgeRegion = ref<'global' | 'us-east' | 'eu-central' | 'ap-south'>('global')
const f21TtlSeconds = ref('300')
const f21StreamingChunkKb = ref('64')
const f21Http3Enabled = ref(true)

const f22DocumentId = ref('doc-crdt-workspace-001')
const f22CrdtEngine = ref<'yjs' | 'automerge' | 'loro'>('yjs')
const f22PresenceTtlSeconds = ref('30')
const f22MaxCollaborators = ref('50')
const f22CursorBroadcast = ref(true)

const f23DashboardId = ref('dash-exec-kpi-overview')
const f23AggregationWindow = ref<'hourly' | 'daily' | 'weekly' | 'monthly'>('daily')
const f23EmbedMode = ref<'iframe_signed' | 'sdk_component' | 'headless_json'>('sdk_component')
const f23RefreshIntervalSeconds = ref('60')
const f23RowLevelSecurity = ref(true)

const f24TemplateSlug = ref('exec-quarterly-branded-v1')
const f24PageSize = ref<'a4' | 'letter' | 'legal'>('a4')
const f24BrandProfile = ref<'default_light' | 'corporate_dark' | 'minimal_print'>('default_light')
const f24Dpi = ref('300')
const f24EmbedFonts = ref(true)

const f25FlagKey = ref('edge_streaming_v2')
const f25RolloutPercentage = ref('25')
const f25TargetingScope = ref<'all_tenants' | 'canary_ring' | 'enterprise_only' | 'internal'>('canary_ring')
const f25SdkEvaluationMode = ref<'local_cached' | 'remote_streaming' | 'hybrid'>('hybrid')
const f25KillSwitchEnabled = ref(true)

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

const computedCreatePayload = computed<Record<string, unknown>>(() => {
  const base = {
    schema_version: 'internal.core.v1',
    feature_id: activeFeature.value.code,
    simulate_pool_degraded: simulatePoolDegraded.value,
  }

  switch (selectedFeatureCode.value) {
    case 'R31-F21':
      return {
        ...base,
        cache_strategy: f21CacheStrategy.value,
        edge_region: f21EdgeRegion.value,
        ttl_seconds: Number.parseInt(f21TtlSeconds.value, 10) || 0,
        streaming_chunk_kb: Number.parseInt(f21StreamingChunkKb.value, 10) || 64,
        http3_enabled: f21Http3Enabled.value,
      }
    case 'R31-F22':
      return {
        ...base,
        document_id: f22DocumentId.value.trim(),
        crdt_engine: f22CrdtEngine.value,
        presence_ttl_seconds: Number.parseInt(f22PresenceTtlSeconds.value, 10) || 30,
        max_collaborators: Number.parseInt(f22MaxCollaborators.value, 10) || 50,
        cursor_broadcast: f22CursorBroadcast.value,
      }
    case 'R31-F23':
      return {
        ...base,
        dashboard_id: f23DashboardId.value.trim(),
        aggregation_window: f23AggregationWindow.value,
        embed_mode: f23EmbedMode.value,
        refresh_interval_seconds: Number.parseInt(f23RefreshIntervalSeconds.value, 10) || 60,
        row_level_security: f23RowLevelSecurity.value,
      }
    case 'R31-F24':
      return {
        ...base,
        template_slug: f24TemplateSlug.value.trim(),
        page_size: f24PageSize.value,
        brand_profile: f24BrandProfile.value,
        dpi: Number.parseInt(f24Dpi.value, 10) || 300,
        embed_fonts: f24EmbedFonts.value,
      }
    case 'R31-F25':
      return {
        ...base,
        flag_key: f25FlagKey.value.trim(),
        rollout_percentage: Number.parseInt(f25RolloutPercentage.value, 10) || 0,
        targeting_scope: f25TargetingScope.value,
        sdk_evaluation_mode: f25SdkEvaluationMode.value,
        kill_switch_enabled: f25KillSwitchEnabled.value,
      }
    default:
      return base
  }
})

const createPayloadPreview = computed<string>(() => {
  return JSON.stringify(computedCreatePayload.value, null, 2)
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

function validateCreateForm(): string {
  switch (selectedFeatureCode.value) {
    case 'R31-F21': {
      const ttl = Number.parseInt(f21TtlSeconds.value, 10)
      if (!Number.isFinite(ttl) || ttl < 0) return 'ttl_seconds must be 0 or greater.'
      const chunkKb = Number.parseInt(f21StreamingChunkKb.value, 10)
      if (!Number.isFinite(chunkKb) || chunkKb < 1) return 'streaming_chunk_kb must be at least 1.'
      return ''
    }
    case 'R31-F22': {
      if (!f22DocumentId.value.trim()) return 'document_id is required.'
      const presenceTtl = Number.parseInt(f22PresenceTtlSeconds.value, 10)
      if (!Number.isFinite(presenceTtl) || presenceTtl < 5) return 'presence_ttl_seconds must be at least 5.'
      const maxCollab = Number.parseInt(f22MaxCollaborators.value, 10)
      if (!Number.isFinite(maxCollab) || maxCollab < 1) return 'max_collaborators must be at least 1.'
      return ''
    }
    case 'R31-F23': {
      if (!f23DashboardId.value.trim()) return 'dashboard_id is required.'
      const refresh = Number.parseInt(f23RefreshIntervalSeconds.value, 10)
      if (!Number.isFinite(refresh) || refresh < 10) return 'refresh_interval_seconds must be at least 10.'
      return ''
    }
    case 'R31-F24': {
      if (!f24TemplateSlug.value.trim()) return 'template_slug is required.'
      const dpi = Number.parseInt(f24Dpi.value, 10)
      if (!Number.isFinite(dpi) || dpi < 72) return 'dpi must be at least 72.'
      return ''
    }
    case 'R31-F25': {
      if (!f25FlagKey.value.trim()) return 'flag_key is required.'
      const pct = Number.parseInt(f25RolloutPercentage.value, 10)
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return 'rollout_percentage must be between 0 and 100.'
      return ''
    }
    default:
      return ''
  }
}

function selectFeature(code: FeatureCode): void {
  selectedFeatureCode.value = code
  idempotencyKey.value = createIdempotencyKey(code)
  formValidationError.value = ''
  editingRecordId.value = null
  editPayloadText.value = ''
  editParseError.value = ''
  records.value = []
  listState.value = 'idle'
  listErrorEnvelope.value = null
  degradedBannerMessage.value = ''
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
  formValidationError.value = validateCreateForm()
  if (formValidationError.value) return

  isSubmittingCreate.value = true
  try {
    const response = await fetch(activeFeature.value.endpoint, {
      method: 'POST',
      headers: buildRequestHeaders(true),
      body: JSON.stringify(computedCreatePayload.value),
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
    parsedPatchPayload = JSON.parse(editPayloadText.value) as Record<string, unknown>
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
        <span class="text-[var(--text-primary)]">Batch 5 Unified Console</span>
      </nav>
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Batch 5 Unified CRUD Console (R31-F21 to R31-F25)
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
      aria-label="Batch 5 Feature Selector"
      class="flex flex-wrap items-center gap-2"
    >
      <Button
        v-for="feature in FEATURES"
        :id="`batch5-tab-${feature.code.toLowerCase()}`"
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

    <Card id="batch5-auth-card" :hoverable="false">
      <div class="space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 class="text-sm font-semibold text-[var(--text-primary)]">
              Authenticated Credential Bar
            </h2>
            <p class="text-xs text-[var(--text-secondary)]">
              Provide an API key or Bearer token at runtime. Credentials are never hardcoded.
            </p>
          </div>
          <div class="flex items-center gap-2">
            <Button
              id="batch5-auth-mode-apikey"
              :variant="authMode === 'api_key' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'api_key'"
            >
              x-api-key
            </Button>
            <Button
              id="batch5-auth-mode-bearer"
              :variant="authMode === 'bearer' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'bearer'"
            >
              Bearer Token
            </Button>
            <Badge :variant="activeCredentialReady ? 'success' : 'warning'">
              {{ activeCredentialReady ? 'Credential Set' : 'Missing Credential' }}
            </Badge>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div v-if="authMode === 'api_key'" class="space-y-1.5">
            <label for="batch5-input-apikey" class="block text-xs font-medium text-[var(--text-secondary)]">
              x-api-key Header
            </label>
            <Input
              id="batch5-input-apikey"
              v-model="apiKeyValue"
              type="password"
              placeholder="Enter x-api-key credential"
            />
          </div>

          <div v-else class="space-y-1.5">
            <label for="batch5-input-bearer" class="block text-xs font-medium text-[var(--text-secondary)]">
              Authorization Bearer Token
            </label>
            <Input
              id="batch5-input-bearer"
              v-model="bearerTokenValue"
              type="password"
              placeholder="Enter Bearer token"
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
      <Card id="batch5-create-card" :hoverable="false" class="xl:col-span-5">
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
            <label for="batch5-input-idempotency" class="block text-xs font-medium text-[var(--text-secondary)]">
              Idempotency-Key Header
            </label>
            <div class="flex items-center gap-2">
              <Input
                id="batch5-input-idempotency"
                v-model="idempotencyKey"
                type="text"
                placeholder="Auto-generated Idempotency-Key"
              />
              <Button
                id="batch5-btn-regen-idem"
                variant="secondary"
                size="sm"
                @click="regenerateIdempotencyKey"
              >
                Regenerate
              </Button>
            </div>
          </div>

          <div v-if="selectedFeatureCode === 'R31-F21'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f21-cache-strategy" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Cache Strategy
                </label>
                <select
                  id="f21-cache-strategy"
                  v-model="f21CacheStrategy"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="stale_while_revalidate">stale_while_revalidate</option>
                  <option value="edge_ttl">edge_ttl</option>
                  <option value="bypass">bypass</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f21-edge-region" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Edge Region
                </label>
                <select
                  id="f21-edge-region"
                  v-model="f21EdgeRegion"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="global">global</option>
                  <option value="us-east">us-east</option>
                  <option value="eu-central">eu-central</option>
                  <option value="ap-south">ap-south</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f21-ttl-seconds" class="block text-xs font-medium text-[var(--text-secondary)]">
                  TTL Seconds
                </label>
                <Input id="f21-ttl-seconds" v-model="f21TtlSeconds" type="number" placeholder="300" />
              </div>
              <div class="space-y-1">
                <label for="f21-streaming-chunk-kb" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Streaming Chunk (KB)
                </label>
                <Input id="f21-streaming-chunk-kb" v-model="f21StreamingChunkKb" type="number" placeholder="64" />
              </div>
            </div>
            <label for="f21-http3-enabled" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f21-http3-enabled"
                v-model="f21Http3Enabled"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable HTTP/3 QUIC Edge Streaming</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F22'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f22-document-id" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Document ID
                </label>
                <Input id="f22-document-id" v-model="f22DocumentId" type="text" placeholder="doc-crdt-workspace-001" />
              </div>
              <div class="space-y-1">
                <label for="f22-crdt-engine" class="block text-xs font-medium text-[var(--text-secondary)]">
                  CRDT Engine
                </label>
                <select
                  id="f22-crdt-engine"
                  v-model="f22CrdtEngine"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="yjs">yjs</option>
                  <option value="automerge">automerge</option>
                  <option value="loro">loro</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f22-presence-ttl" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Presence TTL (Seconds)
                </label>
                <Input id="f22-presence-ttl" v-model="f22PresenceTtlSeconds" type="number" placeholder="30" />
              </div>
              <div class="space-y-1">
                <label for="f22-max-collaborators" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Max Collaborators
                </label>
                <Input id="f22-max-collaborators" v-model="f22MaxCollaborators" type="number" placeholder="50" />
              </div>
            </div>
            <label for="f22-cursor-broadcast" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f22-cursor-broadcast"
                v-model="f22CursorBroadcast"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Broadcast Live Cursor &amp; Selection Presence</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F23'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f23-dashboard-id" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Dashboard ID
                </label>
                <Input id="f23-dashboard-id" v-model="f23DashboardId" type="text" placeholder="dash-exec-kpi-overview" />
              </div>
              <div class="space-y-1">
                <label for="f23-aggregation-window" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Aggregation Window
                </label>
                <select
                  id="f23-aggregation-window"
                  v-model="f23AggregationWindow"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="hourly">hourly</option>
                  <option value="daily">daily</option>
                  <option value="weekly">weekly</option>
                  <option value="monthly">monthly</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f23-embed-mode" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Embed Mode
                </label>
                <select
                  id="f23-embed-mode"
                  v-model="f23EmbedMode"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="iframe_signed">iframe_signed</option>
                  <option value="sdk_component">sdk_component</option>
                  <option value="headless_json">headless_json</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f23-refresh-interval" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Refresh Interval (Seconds)
                </label>
                <Input id="f23-refresh-interval" v-model="f23RefreshIntervalSeconds" type="number" placeholder="60" />
              </div>
            </div>
            <label for="f23-row-level-security" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f23-row-level-security"
                v-model="f23RowLevelSecurity"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enforce Tenant Row-Level Security</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F24'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f24-template-slug" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Report Template Slug
                </label>
                <Input id="f24-template-slug" v-model="f24TemplateSlug" type="text" placeholder="exec-quarterly-branded-v1" />
              </div>
              <div class="space-y-1">
                <label for="f24-page-size" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Page Size
                </label>
                <select
                  id="f24-page-size"
                  v-model="f24PageSize"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="a4">a4</option>
                  <option value="letter">letter</option>
                  <option value="legal">legal</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f24-brand-profile" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Brand Profile
                </label>
                <select
                  id="f24-brand-profile"
                  v-model="f24BrandProfile"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="default_light">default_light</option>
                  <option value="corporate_dark">corporate_dark</option>
                  <option value="minimal_print">minimal_print</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f24-dpi" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Render DPI
                </label>
                <Input id="f24-dpi" v-model="f24Dpi" type="number" placeholder="300" />
              </div>
            </div>
            <label for="f24-embed-fonts" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f24-embed-fonts"
                v-model="f24EmbedFonts"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Embed Deterministic Font Subsets</span>
            </label>
          </div>

          <div v-else class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f25-flag-key" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Feature Flag Key
                </label>
                <Input id="f25-flag-key" v-model="f25FlagKey" type="text" placeholder="edge_streaming_v2" />
              </div>
              <div class="space-y-1">
                <label for="f25-rollout-percentage" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Rollout Percentage
                </label>
                <Input id="f25-rollout-percentage" v-model="f25RolloutPercentage" type="number" placeholder="25" />
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f25-targeting-scope" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Targeting Scope
                </label>
                <select
                  id="f25-targeting-scope"
                  v-model="f25TargetingScope"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="all_tenants">all_tenants</option>
                  <option value="canary_ring">canary_ring</option>
                  <option value="enterprise_only">enterprise_only</option>
                  <option value="internal">internal</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f25-sdk-eval-mode" class="block text-xs font-medium text-[var(--text-secondary)]">
                  SDK Evaluation Mode
                </label>
                <select
                  id="f25-sdk-eval-mode"
                  v-model="f25SdkEvaluationMode"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="local_cached">local_cached</option>
                  <option value="remote_streaming">remote_streaming</option>
                  <option value="hybrid">hybrid</option>
                </select>
              </div>
            </div>
            <label for="f25-kill-switch" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f25-kill-switch"
                v-model="f25KillSwitchEnabled"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable Emergency Rollout Kill Switch</span>
            </label>
          </div>

          <div class="flex items-center justify-between gap-3 py-1">
            <label for="batch5-toggle-degraded" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="batch5-toggle-degraded"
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

          <div class="space-y-1">
            <span class="block text-xs font-medium text-[var(--text-secondary)]">
              Serialized Request Payload
            </span>
            <pre class="p-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs text-[var(--text-secondary)] overflow-x-auto max-h-44">{{ createPayloadPreview }}</pre>
          </div>

          <p v-if="formValidationError" class="text-xs text-red-500 font-mono">
            {{ formValidationError }}
          </p>

          <div class="flex items-center gap-2 pt-1">
            <Button
              id="batch5-btn-submit-post"
              variant="primary"
              :loading="isSubmittingCreate"
              @click="submitCreate"
            >
              Execute POST Create
            </Button>
            <Button
              id="batch5-btn-refresh-get"
              variant="secondary"
              :loading="isLoadingList"
              @click="fetchRecords"
            >
              Refresh GET List
            </Button>
          </div>
        </div>
      </Card>

      <Card id="batch5-list-card" :hoverable="false" class="xl:col-span-7">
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
                id="batch5-btn-list-reload"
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
            id="batch5-degraded-banner"
            class="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 space-y-1"
          >
            <p class="font-semibold">Degraded Fallback Active (OWN18_PROVIDER_UNAVAILABLE)</p>
            <p>{{ degradedBannerMessage || 'Upstream provider pool degraded; showing fallback records.' }}</p>
          </div>

          <div
            v-if="listState === 'loading'"
            id="batch5-state-loading"
            class="py-10 text-center text-sm text-[var(--text-secondary)]"
          >
            Loading records from {{ activeFeature.endpoint }}...
          </div>

          <div
            v-else-if="listState === 'error' && listErrorEnvelope"
            id="batch5-state-error"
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
            id="batch5-state-empty"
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
                      :id="`batch5-btn-edit-${record.id}`"
                      variant="secondary"
                      size="sm"
                      @click="openEditRecord(record)"
                    >
                      PATCH
                    </Button>
                    <Button
                      :id="`batch5-btn-delete-${record.id}`"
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
            id="batch5-patch-panel"
            class="mt-4 p-4 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] space-y-3"
          >
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-[var(--text-primary)]">
                Optimistic-Locked Update (PATCH): <span class="font-mono">{{ editingRecordId }}</span>
              </h3>
              <Button id="batch5-btn-cancel-patch" variant="ghost" size="sm" @click="cancelEdit">
                Cancel
              </Button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="space-y-1">
                <label for="batch5-input-expected-version" class="block text-xs text-[var(--text-secondary)]">
                  expected_version
                </label>
                <Input
                  id="batch5-input-expected-version"
                  v-model="editExpectedVersion"
                  type="number"
                  size="sm"
                />
              </div>
              <div class="sm:col-span-2 flex items-end justify-end gap-2">
                <Button
                  id="batch5-btn-submit-patch"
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
              id="batch5-textarea-patch-payload"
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

    <Card id="batch5-telemetry-card" :hoverable="false">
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
