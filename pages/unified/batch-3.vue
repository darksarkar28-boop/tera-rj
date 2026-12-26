<script setup lang="ts">
import { ref, computed } from 'vue'
import Card from '~/components/ui/Card.vue'
import Button from '~/components/ui/Button.vue'
import Badge from '~/components/ui/Badge.vue'
import Input from '~/components/ui/Input.vue'

type FeatureCode = 'R31-F11' | 'R31-F12' | 'R31-F13' | 'R31-F14' | 'R31-F15'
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
    code: 'R31-F11',
    shortLabel: 'F11 Telemetry',
    title: 'R07 Telemetry, Error & Usage Metering Hook',
    endpoint: '/api/v2/tera_rj/r07-telemetry-error-usage-metering-hook',
    eventType: 'com.aether.r31.r07_telemetry_error_usage_metering_hook.v1',
  },
  {
    code: 'R31-F12',
    shortLabel: 'F12 MCP Schema',
    title: 'Typed MCP Server Tool Schema Contract',
    endpoint: '/api/v2/tera_rj/typed-mcp-server-tool-schema-contract',
    eventType: 'com.aether.r31.typed_mcp_server_tool_schema_contract.v1',
  },
  {
    code: 'R31-F13',
    shortLabel: 'F13 CloudEvents',
    title: 'R03 CloudEvents Durable Workflow Bridge',
    endpoint: '/api/v2/tera_rj/r03-cloudevents-durable-workflow-bridge',
    eventType: 'com.aether.r31.r03_cloudevents_durable_workflow_bridge.v1',
  },
  {
    code: 'R31-F14',
    shortLabel: 'F14 Hybrid Search',
    title: 'R24 Hybrid Lexical & Vector Search Adapter',
    endpoint: '/api/v2/tera_rj/r24-hybrid-lexical-vector-search-adapter',
    eventType: 'com.aether.r31.r24_hybrid_lexical_vector_search_adapter.v1',
  },
  {
    code: 'R31-F15',
    shortLabel: 'F15 CI Regression',
    title: 'Automated Contract & Load Regression CI Suite',
    endpoint: '/api/v2/tera_rj/automated-contract-load-regression-ci-suite',
    eventType: 'com.aether.r31.automated_contract_load_regression_ci_suite.v1',
  },
]

function createIdempotencyKey(featureCode: FeatureCode): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `idem-${featureCode.toLowerCase()}-${randomPart}`
}

const selectedFeatureCode = ref<FeatureCode>('R31-F11')
const authMode = ref<AuthMode>('api_key')
const apiKeyValue = ref('')
const bearerTokenValue = ref('')
const idempotencyKey = ref(createIdempotencyKey('R31-F11'))
const simulatePoolDegraded = ref(false)

// Feature-specific form state
const f11MetricName = ref('api.requests.count')
const f11ServiceName = ref('tera-rj-api')
const f11UnitCount = ref('100')
const f11BillingTier = ref<'free' | 'pro' | 'enterprise'>('pro')
const f11ErrorCode = ref('')
const f11EmitOtelSpan = ref(true)

const f12ToolName = ref('resolve_media_metadata')
const f12McpVersion = ref('2025-03-26')
const f12InputSchemaText = ref('{\n  "type": "object",\n  "properties": {\n    "url": { "type": "string" }\n  },\n  "required": ["url"]\n}')
const f12StrictValidation = ref(true)
const f12ReadOnlyHint = ref(true)

const f13WorkflowName = ref('media-ingest-pipeline')
const f13EventSource = ref('/api/v2/tera_rj/r03-cloudevents-durable-workflow-bridge')
const f13EventType = ref('com.aether.r31.workflow.dispatched.v1')
const f13MaxRetries = ref('3')
const f13DurableReplay = ref(true)

const f14QueryText = ref('encrypted share vault architecture')
const f14IndexName = ref('tera-rj-unified-idx')
const f14TopK = ref('10')
const f14LexicalWeight = ref('0.4')
const f14VectorWeight = ref('0.6')
const f14RerankEnabled = ref(true)

const f15SuiteName = ref('batch-3-contract-load-ci')
const f15TargetEnv = ref<'staging' | 'canary' | 'production'>('staging')
const f15ConcurrencyVus = ref('50')
const f15P95BudgetMs = ref('250')
const f15FailOnSchemaDrift = ref(true)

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

function parseMcpInputSchema(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(f12InputSchemaText.value) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { type: 'object' }
  } catch {
    return { type: 'object', parse_error: true }
  }
}

const computedCreatePayload = computed<Record<string, unknown>>(() => {
  const base = {
    schema_version: 'internal.core.v1',
    feature_id: activeFeature.value.code,
    simulate_pool_degraded: simulatePoolDegraded.value,
  }

  switch (selectedFeatureCode.value) {
    case 'R31-F11':
      return {
        ...base,
        metric_name: f11MetricName.value.trim(),
        service_name: f11ServiceName.value.trim(),
        unit_count: Number.parseInt(f11UnitCount.value, 10) || 1,
        billing_tier: f11BillingTier.value,
        error_code: f11ErrorCode.value.trim() || undefined,
        emit_otel_span: f11EmitOtelSpan.value,
      }
    case 'R31-F12':
      return {
        ...base,
        tool_name: f12ToolName.value.trim(),
        mcp_version: f12McpVersion.value.trim(),
        input_schema: parseMcpInputSchema(),
        strict_validation: f12StrictValidation.value,
        read_only_hint: f12ReadOnlyHint.value,
      }
    case 'R31-F13':
      return {
        ...base,
        workflow_name: f13WorkflowName.value.trim(),
        event_source: f13EventSource.value.trim(),
        event_type: f13EventType.value.trim(),
        max_retries: Number.parseInt(f13MaxRetries.value, 10) || 3,
        durable_replay: f13DurableReplay.value,
      }
    case 'R31-F14':
      return {
        ...base,
        query_text: f14QueryText.value.trim(),
        index_name: f14IndexName.value.trim(),
        top_k: Number.parseInt(f14TopK.value, 10) || 10,
        lexical_weight: Number.parseFloat(f14LexicalWeight.value) || 0.4,
        vector_weight: Number.parseFloat(f14VectorWeight.value) || 0.6,
        rerank_enabled: f14RerankEnabled.value,
      }
    case 'R31-F15':
      return {
        ...base,
        suite_name: f15SuiteName.value.trim(),
        target_env: f15TargetEnv.value,
        concurrency_vus: Number.parseInt(f15ConcurrencyVus.value, 10) || 50,
        p95_budget_ms: Number.parseInt(f15P95BudgetMs.value, 10) || 250,
        fail_on_schema_drift: f15FailOnSchemaDrift.value,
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
    case 'R31-F11':
      if (!f11MetricName.value.trim()) return 'metric_name is required.'
      if (!f11ServiceName.value.trim()) return 'service_name is required.'
      if ((Number.parseInt(f11UnitCount.value, 10) || 0) < 1) return 'unit_count must be at least 1.'
      return ''
    case 'R31-F12':
      if (!f12ToolName.value.trim()) return 'tool_name is required.'
      if (!f12McpVersion.value.trim()) return 'mcp_version is required.'
      try {
        const parsed = JSON.parse(f12InputSchemaText.value) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return 'input_schema must be a JSON object.'
        }
      } catch {
        return 'input_schema must be valid JSON.'
      }
      return ''
    case 'R31-F13':
      if (!f13WorkflowName.value.trim()) return 'workflow_name is required.'
      if (!f13EventSource.value.trim()) return 'event_source is required.'
      if (!f13EventType.value.trim()) return 'event_type is required.'
      return ''
    case 'R31-F14':
      if (!f14QueryText.value.trim()) return 'query_text is required.'
      if (!f14IndexName.value.trim()) return 'index_name is required.'
      if ((Number.parseInt(f14TopK.value, 10) || 0) < 1) return 'top_k must be at least 1.'
      return ''
    case 'R31-F15':
      if (!f15SuiteName.value.trim()) return 'suite_name is required.'
      if ((Number.parseInt(f15ConcurrencyVus.value, 10) || 0) < 1) return 'concurrency_vus must be at least 1.'
      if ((Number.parseInt(f15P95BudgetMs.value, 10) || 0) < 1) return 'p95_budget_ms must be positive.'
      return ''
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
  if (selectedFeatureCode.value === 'R31-F14' && f14QueryText.value.trim()) {
    params.set('q', f14QueryText.value.trim())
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
        <span class="text-[var(--text-primary)]">Batch 3 Unified Console</span>
      </nav>
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Batch 3 Unified CRUD Console (R31-F11 to R31-F15)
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
      aria-label="Batch 3 Feature Selector"
      class="flex flex-wrap items-center gap-2"
    >
      <Button
        v-for="feature in FEATURES"
        :id="`batch3-tab-${feature.code.toLowerCase()}`"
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

    <Card id="batch3-auth-card" :hoverable="false">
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
              id="batch3-auth-mode-apikey"
              :variant="authMode === 'api_key' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'api_key'"
            >
              x-api-key
            </Button>
            <Button
              id="batch3-auth-mode-bearer"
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
            <label for="batch3-input-apikey" class="block text-xs font-medium text-[var(--text-secondary)]">
              x-api-key Header
            </label>
            <Input
              id="batch3-input-apikey"
              v-model="apiKeyValue"
              type="password"
              placeholder="Enter x-api-key credential"
            />
          </div>

          <div v-else class="space-y-1.5">
            <label for="batch3-input-bearer" class="block text-xs font-medium text-[var(--text-secondary)]">
              Authorization Bearer Token
            </label>
            <Input
              id="batch3-input-bearer"
              v-model="bearerTokenValue"
              type="password"
              placeholder="Enter Bearer token"
            />
          </div>

          <div class="space-y-1.5">
            <span class="block text-xs font-medium text-[var(--text-secondary)]">
              Active Endpoint & Event Contract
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
      <Card id="batch3-create-card" :hoverable="false" class="xl:col-span-5">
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
            <label for="batch3-input-idempotency" class="block text-xs font-medium text-[var(--text-secondary)]">
              Idempotency-Key Header
            </label>
            <div class="flex items-center gap-2">
              <Input
                id="batch3-input-idempotency"
                v-model="idempotencyKey"
                type="text"
                placeholder="Auto-generated Idempotency-Key"
              />
              <Button
                id="batch3-btn-regen-idem"
                variant="secondary"
                size="sm"
                @click="regenerateIdempotencyKey"
              >
                Regenerate
              </Button>
            </div>
          </div>

          <div v-if="selectedFeatureCode === 'R31-F11'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f11-metric-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Metric Name
                </label>
                <Input id="f11-metric-name" v-model="f11MetricName" type="text" placeholder="api.requests.count" />
              </div>
              <div class="space-y-1">
                <label for="f11-service-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Service Name
                </label>
                <Input id="f11-service-name" v-model="f11ServiceName" type="text" placeholder="tera-rj-api" />
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="space-y-1">
                <label for="f11-unit-count" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Unit Count
                </label>
                <Input id="f11-unit-count" v-model="f11UnitCount" type="number" placeholder="100" />
              </div>
              <div class="space-y-1">
                <label for="f11-billing-tier" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Billing Tier
                </label>
                <select
                  id="f11-billing-tier"
                  v-model="f11BillingTier"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="free">free</option>
                  <option value="pro">pro</option>
                  <option value="enterprise">enterprise</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f11-error-code" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Error Code
                </label>
                <Input id="f11-error-code" v-model="f11ErrorCode" type="text" placeholder="Optional error code" />
              </div>
            </div>
            <label for="f11-emit-otel" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f11-emit-otel"
                v-model="f11EmitOtelSpan"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Emit OpenTelemetry Span</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F12'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f12-tool-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Tool Name
                </label>
                <Input id="f12-tool-name" v-model="f12ToolName" type="text" placeholder="resolve_media_metadata" />
              </div>
              <div class="space-y-1">
                <label for="f12-mcp-version" class="block text-xs font-medium text-[var(--text-secondary)]">
                  MCP Protocol Version
                </label>
                <Input id="f12-mcp-version" v-model="f12McpVersion" type="text" placeholder="2025-03-26" />
              </div>
            </div>
            <div class="space-y-1">
              <label for="f12-input-schema" class="block text-xs font-medium text-[var(--text-secondary)]">
                Input JSON Schema
              </label>
              <textarea
                id="f12-input-schema"
                v-model="f12InputSchemaText"
                rows="4"
                spellcheck="false"
                class="w-full p-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] font-mono text-xs focus:outline-none focus:border-[#1447E6]"
              />
            </div>
            <div class="flex flex-wrap items-center gap-4">
              <label for="f12-strict-validation" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  id="f12-strict-validation"
                  v-model="f12StrictValidation"
                  type="checkbox"
                  class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
                />
                <span>Strict Schema Validation</span>
              </label>
              <label for="f12-readonly-hint" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  id="f12-readonly-hint"
                  v-model="f12ReadOnlyHint"
                  type="checkbox"
                  class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
                />
                <span>Read-Only Tool Hint</span>
              </label>
            </div>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F13'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f13-workflow-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Workflow Name
                </label>
                <Input id="f13-workflow-name" v-model="f13WorkflowName" type="text" placeholder="media-ingest-pipeline" />
              </div>
              <div class="space-y-1">
                <label for="f13-max-retries" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Max Retries
                </label>
                <Input id="f13-max-retries" v-model="f13MaxRetries" type="number" placeholder="3" />
              </div>
            </div>
            <div class="space-y-1">
              <label for="f13-event-source" class="block text-xs font-medium text-[var(--text-secondary)]">
                CloudEvent Source
              </label>
              <Input id="f13-event-source" v-model="f13EventSource" type="text" placeholder="/api/v2/tera_rj/r03-cloudevents-durable-workflow-bridge" />
            </div>
            <div class="space-y-1">
              <label for="f13-event-type" class="block text-xs font-medium text-[var(--text-secondary)]">
                CloudEvent Type
              </label>
              <Input id="f13-event-type" v-model="f13EventType" type="text" placeholder="com.aether.r31.workflow.dispatched.v1" />
            </div>
            <label for="f13-durable-replay" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f13-durable-replay"
                v-model="f13DurableReplay"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable Durable Replay</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F14'" class="space-y-3">
            <div class="space-y-1">
              <label for="f14-query-text" class="block text-xs font-medium text-[var(--text-secondary)]">
                Search Query
              </label>
              <Input id="f14-query-text" v-model="f14QueryText" type="text" placeholder="encrypted share vault architecture" />
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f14-index-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Index Name
                </label>
                <Input id="f14-index-name" v-model="f14IndexName" type="text" placeholder="tera-rj-unified-idx" />
              </div>
              <div class="space-y-1">
                <label for="f14-top-k" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Top K
                </label>
                <Input id="f14-top-k" v-model="f14TopK" type="number" placeholder="10" />
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f14-lexical-weight" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Lexical Weight
                </label>
                <Input id="f14-lexical-weight" v-model="f14LexicalWeight" type="number" placeholder="0.4" />
              </div>
              <div class="space-y-1">
                <label for="f14-vector-weight" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Vector Weight
                </label>
                <Input id="f14-vector-weight" v-model="f14VectorWeight" type="number" placeholder="0.6" />
              </div>
            </div>
            <label for="f14-rerank-enabled" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f14-rerank-enabled"
                v-model="f14RerankEnabled"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable Cross-Encoder Rerank</span>
            </label>
          </div>

          <div v-else class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f15-suite-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  CI Suite Name
                </label>
                <Input id="f15-suite-name" v-model="f15SuiteName" type="text" placeholder="batch-3-contract-load-ci" />
              </div>
              <div class="space-y-1">
                <label for="f15-target-env" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Target Environment
                </label>
                <select
                  id="f15-target-env"
                  v-model="f15TargetEnv"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="staging">staging</option>
                  <option value="canary">canary</option>
                  <option value="production">production</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f15-concurrency-vus" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Concurrency (VUs)
                </label>
                <Input id="f15-concurrency-vus" v-model="f15ConcurrencyVus" type="number" placeholder="50" />
              </div>
              <div class="space-y-1">
                <label for="f15-p95-budget" class="block text-xs font-medium text-[var(--text-secondary)]">
                  p95 Latency Budget (ms)
                </label>
                <Input id="f15-p95-budget" v-model="f15P95BudgetMs" type="number" placeholder="250" />
              </div>
            </div>
            <label for="f15-schema-drift" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f15-schema-drift"
                v-model="f15FailOnSchemaDrift"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Fail CI on OpenAPI Schema Drift</span>
            </label>
          </div>

          <div class="flex items-center justify-between gap-3 py-1">
            <label for="batch3-toggle-degraded" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="batch3-toggle-degraded"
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
              id="batch3-btn-submit-post"
              variant="primary"
              :loading="isSubmittingCreate"
              @click="submitCreate"
            >
              Execute POST Create
            </Button>
            <Button
              id="batch3-btn-refresh-get"
              variant="secondary"
              :loading="isLoadingList"
              @click="fetchRecords"
            >
              Refresh GET List
            </Button>
          </div>
        </div>
      </Card>

      <Card id="batch3-list-card" :hoverable="false" class="xl:col-span-7">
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
                id="batch3-btn-list-reload"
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
            id="batch3-degraded-banner"
            class="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 space-y-1"
          >
            <p class="font-semibold">Degraded Fallback Active (OWN18_PROVIDER_UNAVAILABLE)</p>
            <p>{{ degradedBannerMessage || 'Upstream provider pool degraded; showing fallback records.' }}</p>
          </div>

          <div
            v-if="listState === 'loading'"
            id="batch3-state-loading"
            class="py-10 text-center text-sm text-[var(--text-secondary)]"
          >
            Loading records from {{ activeFeature.endpoint }}...
          </div>

          <div
            v-else-if="listState === 'error' && listErrorEnvelope"
            id="batch3-state-error"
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
            id="batch3-state-empty"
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
                      :id="`batch3-btn-edit-${record.id}`"
                      variant="secondary"
                      size="sm"
                      @click="openEditRecord(record)"
                    >
                      PATCH
                    </Button>
                    <Button
                      :id="`batch3-btn-delete-${record.id}`"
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
            id="batch3-patch-panel"
            class="mt-4 p-4 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] space-y-3"
          >
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-[var(--text-primary)]">
                Optimistic-Locked Update (PATCH): <span class="font-mono">{{ editingRecordId }}</span>
              </h3>
              <Button id="batch3-btn-cancel-patch" variant="ghost" size="sm" @click="cancelEdit">
                Cancel
              </Button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="space-y-1">
                <label for="batch3-input-expected-version" class="block text-xs text-[var(--text-secondary)]">
                  expected_version
                </label>
                <Input
                  id="batch3-input-expected-version"
                  v-model="editExpectedVersion"
                  type="number"
                  size="sm"
                />
              </div>
              <div class="sm:col-span-2 flex items-end justify-end gap-2">
                <Button
                  id="batch3-btn-submit-patch"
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
              id="batch3-textarea-patch-payload"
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

    <Card id="batch3-telemetry-card" :hoverable="false">
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--text-primary)]">
            Last Response Telemetry & Error Envelope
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
