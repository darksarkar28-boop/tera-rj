<script setup lang="ts">
import { ref, computed } from 'vue'
import Card from '~/components/ui/Card.vue'
import Button from '~/components/ui/Button.vue'
import Badge from '~/components/ui/Badge.vue'
import Input from '~/components/ui/Input.vue'

type FeatureCode = 'R31-F16' | 'R31-F17' | 'R31-F18' | 'R31-F19' | 'R31-F20'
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
    code: 'R31-F16',
    shortLabel: 'F16 Frozen SDKs',
    title: 'Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs',
    endpoint: '/api/v2/tera_rj/frozen-v1-0-openapi-grpc-typed-client-sdks',
    eventType: 'com.aether.r31.frozen_v1_0_openapi_grpc_typed_client_sdks.v1',
  },
  {
    code: 'R31-F17',
    shortLabel: 'F17 Partitioning',
    title: 'Postgres/Object-Store Partitioning & Backup',
    endpoint: '/api/v2/tera_rj/postgres-object-store-partitioning-backup',
    eventType: 'com.aether.r31.postgres_object_store_partitioning_backup.v1',
  },
  {
    code: 'R31-F18',
    shortLabel: 'F18 ZK Vault',
    title: 'R08 Zero-Knowledge E2EE Sensitive Vault Mode',
    endpoint: '/api/v2/tera_rj/r08-zero-knowledge-e2ee-sensitive-vault-mode',
    eventType: 'com.aether.r31.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1',
  },
  {
    code: 'R31-F19',
    shortLabel: 'F19 Importer',
    title: 'Zero-Friction Importer & Interactive Templates',
    endpoint: '/api/v2/tera_rj/zero-friction-importer-interactive-templates',
    eventType: 'com.aether.r31.zero_friction_importer_interactive_templates.v1',
  },
  {
    code: 'R31-F20',
    shortLabel: 'F20 Billing',
    title: 'Stripe/Usage Metering & Self-Serve Billing',
    endpoint: '/api/v2/tera_rj/stripe-usage-metering-self-serve-billing',
    eventType: 'com.aether.r31.stripe_usage_metering_self_serve_billing.v1',
  },
]

function createIdempotencyKey(featureCode: FeatureCode): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `idem-${featureCode.toLowerCase()}-${randomPart}`
}

const selectedFeatureCode = ref<FeatureCode>('R31-F16')
const authMode = ref<AuthMode>('api_key')
const apiKeyValue = ref('')
const bearerTokenValue = ref('')
const idempotencyKey = ref(createIdempotencyKey('R31-F16'))
const simulatePoolDegraded = ref(false)

const f16SdkLanguage = ref<'typescript' | 'python' | 'go' | 'rust'>('typescript')
const f16ContractVersion = ref('1.0.0')
const f16Protocol = ref<'openapi_3_1' | 'grpc_proto3' | 'dual'>('dual')
const f16PackageName = ref('@tera-rj/client-sdk')
const f16StrictTyping = ref(true)

const f17PartitionStrategy = ref<'monthly_range' | 'hash_tenant' | 'time_tenant'>('monthly_range')
const f17StorageTier = ref<'postgres_primary' | 's3_cold_archive' | 'tiered_hybrid'>('tiered_hybrid')
const f17RetentionDays = ref('90')
const f17BackupBucket = ref('tera-rj-backups-prod')
const f17WalArchiving = ref(true)

const f18VaultName = ref('sensitive-zero-knowledge-vault')
const f18CipherSuite = ref<'aes_256_gcm' | 'xchacha20_poly1305'>('aes_256_gcm')
const f18KdfAlgorithm = ref<'argon2id' | 'scrypt'>('argon2id')
const f18KeyFingerprint = ref('sha256:zk-root-001')
const f18ZeroKnowledgeOnly = ref(true)

const f19SourceFormat = ref<'csv' | 'json' | 'notion' | 'airtable' | 'openapi'>('csv')
const f19TemplateId = ref('tmpl-quickstart-media-hub')
const f19BatchSize = ref('500')
const f19DryRun = ref(false)
const f19AutoMapColumns = ref(true)

const f20MeterEventName = ref('api_requests_metered')
const f20BillingPlan = ref<'starter' | 'pro' | 'scale' | 'enterprise'>('pro')
const f20Quantity = ref('1000')
const f20Currency = ref<'usd' | 'eur' | 'inr'>('usd')
const f20SelfServePortal = ref(true)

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
    case 'R31-F16':
      return {
        ...base,
        sdk_language: f16SdkLanguage.value,
        contract_version: f16ContractVersion.value.trim(),
        protocol: f16Protocol.value,
        package_name: f16PackageName.value.trim(),
        strict_typing: f16StrictTyping.value,
      }
    case 'R31-F17':
      return {
        ...base,
        partition_strategy: f17PartitionStrategy.value,
        storage_tier: f17StorageTier.value,
        retention_days: Number.parseInt(f17RetentionDays.value, 10) || 90,
        backup_bucket: f17BackupBucket.value.trim(),
        wal_archiving: f17WalArchiving.value,
      }
    case 'R31-F18':
      return {
        ...base,
        vault_name: f18VaultName.value.trim(),
        cipher_suite: f18CipherSuite.value,
        kdf_algorithm: f18KdfAlgorithm.value,
        key_fingerprint: f18KeyFingerprint.value.trim(),
        zero_knowledge_only: f18ZeroKnowledgeOnly.value,
      }
    case 'R31-F19':
      return {
        ...base,
        source_format: f19SourceFormat.value,
        template_id: f19TemplateId.value.trim(),
        batch_size: Number.parseInt(f19BatchSize.value, 10) || 500,
        dry_run: f19DryRun.value,
        auto_map_columns: f19AutoMapColumns.value,
      }
    case 'R31-F20':
      return {
        ...base,
        meter_event_name: f20MeterEventName.value.trim(),
        billing_plan: f20BillingPlan.value,
        quantity: Number.parseInt(f20Quantity.value, 10) || 1,
        currency: f20Currency.value,
        self_serve_portal: f20SelfServePortal.value,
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
    case 'R31-F16':
      if (!f16ContractVersion.value.trim()) return 'contract_version is required.'
      if (!f16PackageName.value.trim()) return 'package_name is required.'
      return ''
    case 'R31-F17':
      if (!f17BackupBucket.value.trim()) return 'backup_bucket is required.'
      if ((Number.parseInt(f17RetentionDays.value, 10) || 0) < 1) return 'retention_days must be at least 1.'
      return ''
    case 'R31-F18':
      if (!f18VaultName.value.trim()) return 'vault_name is required.'
      if (!f18KeyFingerprint.value.trim()) return 'key_fingerprint is required.'
      return ''
    case 'R31-F19':
      if (!f19TemplateId.value.trim()) return 'template_id is required.'
      if ((Number.parseInt(f19BatchSize.value, 10) || 0) < 1) return 'batch_size must be at least 1.'
      return ''
    case 'R31-F20':
      if (!f20MeterEventName.value.trim()) return 'meter_event_name is required.'
      if ((Number.parseInt(f20Quantity.value, 10) || 0) < 1) return 'quantity must be at least 1.'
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
        <span class="text-[var(--text-primary)]">Batch 4 Unified Console</span>
      </nav>
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Batch 4 Unified CRUD Console (R31-F16 to R31-F20)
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
      aria-label="Batch 4 Feature Selector"
      class="flex flex-wrap items-center gap-2"
    >
      <Button
        v-for="feature in FEATURES"
        :id="`batch4-tab-${feature.code.toLowerCase()}`"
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

    <Card id="batch4-auth-card" :hoverable="false">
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
              id="batch4-auth-mode-apikey"
              :variant="authMode === 'api_key' ? 'primary' : 'outline'"
              size="sm"
              @click="authMode = 'api_key'"
            >
              x-api-key
            </Button>
            <Button
              id="batch4-auth-mode-bearer"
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
            <label for="batch4-input-apikey" class="block text-xs font-medium text-[var(--text-secondary)]">
              x-api-key Header
            </label>
            <Input
              id="batch4-input-apikey"
              v-model="apiKeyValue"
              type="password"
              placeholder="Enter x-api-key credential"
            />
          </div>

          <div v-else class="space-y-1.5">
            <label for="batch4-input-bearer" class="block text-xs font-medium text-[var(--text-secondary)]">
              Authorization Bearer Token
            </label>
            <Input
              id="batch4-input-bearer"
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
      <Card id="batch4-create-card" :hoverable="false" class="xl:col-span-5">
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
            <label for="batch4-input-idempotency" class="block text-xs font-medium text-[var(--text-secondary)]">
              Idempotency-Key Header
            </label>
            <div class="flex items-center gap-2">
              <Input
                id="batch4-input-idempotency"
                v-model="idempotencyKey"
                type="text"
                placeholder="Auto-generated Idempotency-Key"
              />
              <Button
                id="batch4-btn-regen-idem"
                variant="secondary"
                size="sm"
                @click="regenerateIdempotencyKey"
              >
                Regenerate
              </Button>
            </div>
          </div>

          <div v-if="selectedFeatureCode === 'R31-F16'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f16-sdk-language" class="block text-xs font-medium text-[var(--text-secondary)]">
                  SDK Language
                </label>
                <select
                  id="f16-sdk-language"
                  v-model="f16SdkLanguage"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="typescript">typescript</option>
                  <option value="python">python</option>
                  <option value="go">go</option>
                  <option value="rust">rust</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f16-protocol" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Contract Protocol
                </label>
                <select
                  id="f16-protocol"
                  v-model="f16Protocol"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="openapi_3_1">openapi_3_1</option>
                  <option value="grpc_proto3">grpc_proto3</option>
                  <option value="dual">dual</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f16-contract-version" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Frozen Contract Version
                </label>
                <Input id="f16-contract-version" v-model="f16ContractVersion" type="text" placeholder="1.0.0" />
              </div>
              <div class="space-y-1">
                <label for="f16-package-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Package Name
                </label>
                <Input id="f16-package-name" v-model="f16PackageName" type="text" placeholder="@tera-rj/client-sdk" />
              </div>
            </div>
            <label for="f16-strict-typing" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f16-strict-typing"
                v-model="f16StrictTyping"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enforce Strict Typed SDK Generation</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F17'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f17-partition-strategy" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Partition Strategy
                </label>
                <select
                  id="f17-partition-strategy"
                  v-model="f17PartitionStrategy"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="monthly_range">monthly_range</option>
                  <option value="hash_tenant">hash_tenant</option>
                  <option value="time_tenant">time_tenant</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f17-storage-tier" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Storage Tier
                </label>
                <select
                  id="f17-storage-tier"
                  v-model="f17StorageTier"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="postgres_primary">postgres_primary</option>
                  <option value="s3_cold_archive">s3_cold_archive</option>
                  <option value="tiered_hybrid">tiered_hybrid</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f17-retention-days" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Retention Days
                </label>
                <Input id="f17-retention-days" v-model="f17RetentionDays" type="number" placeholder="90" />
              </div>
              <div class="space-y-1">
                <label for="f17-backup-bucket" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Backup Bucket
                </label>
                <Input id="f17-backup-bucket" v-model="f17BackupBucket" type="text" placeholder="tera-rj-backups-prod" />
              </div>
            </div>
            <label for="f17-wal-archiving" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f17-wal-archiving"
                v-model="f17WalArchiving"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable Continuous WAL Archiving</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F18'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f18-vault-name" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Vault Name
                </label>
                <Input id="f18-vault-name" v-model="f18VaultName" type="text" placeholder="sensitive-zero-knowledge-vault" />
              </div>
              <div class="space-y-1">
                <label for="f18-key-fingerprint" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Key Fingerprint
                </label>
                <Input id="f18-key-fingerprint" v-model="f18KeyFingerprint" type="text" placeholder="sha256:zk-root-001" />
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f18-cipher-suite" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Cipher Suite
                </label>
                <select
                  id="f18-cipher-suite"
                  v-model="f18CipherSuite"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="aes_256_gcm">aes_256_gcm</option>
                  <option value="xchacha20_poly1305">xchacha20_poly1305</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f18-kdf-algorithm" class="block text-xs font-medium text-[var(--text-secondary)]">
                  KDF Algorithm
                </label>
                <select
                  id="f18-kdf-algorithm"
                  v-model="f18KdfAlgorithm"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="argon2id">argon2id</option>
                  <option value="scrypt">scrypt</option>
                </select>
              </div>
            </div>
            <label for="f18-zk-only" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f18-zk-only"
                v-model="f18ZeroKnowledgeOnly"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Zero-Knowledge Client-Side Only Mode</span>
            </label>
          </div>

          <div v-else-if="selectedFeatureCode === 'R31-F19'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f19-source-format" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Source Format
                </label>
                <select
                  id="f19-source-format"
                  v-model="f19SourceFormat"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="csv">csv</option>
                  <option value="json">json</option>
                  <option value="notion">notion</option>
                  <option value="airtable">airtable</option>
                  <option value="openapi">openapi</option>
                </select>
              </div>
              <div class="space-y-1">
                <label for="f19-batch-size" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Batch Size
                </label>
                <Input id="f19-batch-size" v-model="f19BatchSize" type="number" placeholder="500" />
              </div>
            </div>
            <div class="space-y-1">
              <label for="f19-template-id" class="block text-xs font-medium text-[var(--text-secondary)]">
                Interactive Template ID
              </label>
              <Input id="f19-template-id" v-model="f19TemplateId" type="text" placeholder="tmpl-quickstart-media-hub" />
            </div>
            <div class="flex flex-wrap items-center gap-4">
              <label for="f19-dry-run" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  id="f19-dry-run"
                  v-model="f19DryRun"
                  type="checkbox"
                  class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
                />
                <span>Dry Run Validation</span>
              </label>
              <label for="f19-auto-map" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  id="f19-auto-map"
                  v-model="f19AutoMapColumns"
                  type="checkbox"
                  class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
                />
                <span>Auto-Map Columns</span>
              </label>
            </div>
          </div>

          <div v-else class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f20-meter-event" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Meter Event Name
                </label>
                <Input id="f20-meter-event" v-model="f20MeterEventName" type="text" placeholder="api_requests_metered" />
              </div>
              <div class="space-y-1">
                <label for="f20-billing-plan" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Billing Plan
                </label>
                <select
                  id="f20-billing-plan"
                  v-model="f20BillingPlan"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="starter">starter</option>
                  <option value="pro">pro</option>
                  <option value="scale">scale</option>
                  <option value="enterprise">enterprise</option>
                </select>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label for="f20-quantity" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Metered Quantity
                </label>
                <Input id="f20-quantity" v-model="f20Quantity" type="number" placeholder="1000" />
              </div>
              <div class="space-y-1">
                <label for="f20-currency" class="block text-xs font-medium text-[var(--text-secondary)]">
                  Currency
                </label>
                <select
                  id="f20-currency"
                  v-model="f20Currency"
                  class="w-full h-10 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-card)] text-[var(--text-primary)] text-xs focus:outline-none focus:border-[#1447E6]"
                >
                  <option value="usd">usd</option>
                  <option value="eur">eur</option>
                  <option value="inr">inr</option>
                </select>
              </div>
            </div>
            <label for="f20-self-serve" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="f20-self-serve"
                v-model="f20SelfServePortal"
                type="checkbox"
                class="h-4 w-4 rounded border-[var(--border-card)] accent-[var(--primary)]"
              />
              <span>Enable Self-Serve Billing Portal</span>
            </label>
          </div>

          <div class="flex items-center justify-between gap-3 py-1">
            <label for="batch4-toggle-degraded" class="flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer select-none">
              <input
                id="batch4-toggle-degraded"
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
              id="batch4-btn-submit-post"
              variant="primary"
              :loading="isSubmittingCreate"
              @click="submitCreate"
            >
              Execute POST Create
            </Button>
            <Button
              id="batch4-btn-refresh-get"
              variant="secondary"
              :loading="isLoadingList"
              @click="fetchRecords"
            >
              Refresh GET List
            </Button>
          </div>
        </div>
      </Card>

      <Card id="batch4-list-card" :hoverable="false" class="xl:col-span-7">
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
                id="batch4-btn-list-reload"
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
            id="batch4-degraded-banner"
            class="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 space-y-1"
          >
            <p class="font-semibold">Degraded Fallback Active (OWN18_PROVIDER_UNAVAILABLE)</p>
            <p>{{ degradedBannerMessage || 'Upstream provider pool degraded; showing fallback records.' }}</p>
          </div>

          <div
            v-if="listState === 'loading'"
            id="batch4-state-loading"
            class="py-10 text-center text-sm text-[var(--text-secondary)]"
          >
            Loading records from {{ activeFeature.endpoint }}...
          </div>

          <div
            v-else-if="listState === 'error' && listErrorEnvelope"
            id="batch4-state-error"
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
            id="batch4-state-empty"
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
                      :id="`batch4-btn-edit-${record.id}`"
                      variant="secondary"
                      size="sm"
                      @click="openEditRecord(record)"
                    >
                      PATCH
                    </Button>
                    <Button
                      :id="`batch4-btn-delete-${record.id}`"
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
            id="batch4-patch-panel"
            class="mt-4 p-4 rounded-lg border border-[var(--border-card)] bg-[var(--bg-input)] space-y-3"
          >
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-[var(--text-primary)]">
                Optimistic-Locked Update (PATCH): <span class="font-mono">{{ editingRecordId }}</span>
              </h3>
              <Button id="batch4-btn-cancel-patch" variant="ghost" size="sm" @click="cancelEdit">
                Cancel
              </Button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="space-y-1">
                <label for="batch4-input-expected-version" class="block text-xs text-[var(--text-secondary)]">
                  expected_version
                </label>
                <Input
                  id="batch4-input-expected-version"
                  v-model="editExpectedVersion"
                  type="number"
                  size="sm"
                />
              </div>
              <div class="sm:col-span-2 flex items-end justify-end gap-2">
                <Button
                  id="batch4-btn-submit-patch"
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
              id="batch4-textarea-patch-payload"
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

    <Card id="batch4-telemetry-card" :hoverable="false">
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
