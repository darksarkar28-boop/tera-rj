import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  OTelSpanRingBuffer,
  SCHEMA_VERSION,
  sha256Hex,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F29_CONTRACT,
  F29_EVENT_TYPE,
  F29_STATE_TABLE,
  F29CreateRequestSchema,
  F29UpdateRequestSchema,
} from './r02_multilingual_tts_r10_voice_command_mode_schema.ts'

export type VoiceCommandIntent = 'PLAY' | 'PAUSE' | 'SEARCH' | 'EXPORT' | 'CUSTOM'

export interface AudioChunkManifestEntry {
  chunk_index: number
  byte_length: number
  sha256: string
}

export interface VadMetadata {
  model: 'silero-vad-v5-sim'
  threshold: number
  sample_rate_hz: number
  frame_ms: number
  speech_probability: number
  endpoint_detected: boolean
  endpoint_ms: number
  silence_tail_ms: number
}

export interface F29ServiceResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  payload?: Record<string, unknown>
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  deleted?: boolean
  error?: ErrorEnvelope
}

const GENESIS = '0'.repeat(64)
const SLA_P95_TARGET_MS = 220

function classifyVoiceCommandIntent(transcript?: string): {
  intent: VoiceCommandIntent
  confidence: number
  normalized_transcript: string | null
} {
  const normalized = (transcript ?? '').trim().toLowerCase()
  if (!normalized) {
    return { intent: 'CUSTOM', confidence: 0, normalized_transcript: null }
  }
  if (/\b(play|resume|start|speak|read)\b/.test(normalized)) {
    return { intent: 'PLAY', confidence: 0.94, normalized_transcript: normalized }
  }
  if (/\b(pause|stop|mute|halt|cancel)\b/.test(normalized)) {
    return { intent: 'PAUSE', confidence: 0.95, normalized_transcript: normalized }
  }
  if (/\b(search|find|lookup|query|filter)\b/.test(normalized)) {
    return { intent: 'SEARCH', confidence: 0.92, normalized_transcript: normalized }
  }
  if (/\b(export|download|save|share|extract)\b/.test(normalized)) {
    return { intent: 'EXPORT', confidence: 0.91, normalized_transcript: normalized }
  }
  return { intent: 'CUSTOM', confidence: 0.65, normalized_transcript: normalized }
}

function computeVadMetadata(
  textPrompt: string,
  sampleRateHz: number,
  vadThreshold: number,
): VadMetadata {
  const digest = sha256Hex(`${sampleRateHz}:${vadThreshold}:${textPrompt}`)
  const seed = Number.parseInt(digest.slice(0, 8), 16)
  const speechProbability = Number((0.55 + ((seed % 440) / 1000)).toFixed(3))
  const estimatedSpeechMs = Math.max(320, Math.min(30_000, textPrompt.length * 48))
  const silenceTailMs = 160 + (seed % 180)
  return {
    model: 'silero-vad-v5-sim',
    threshold: vadThreshold,
    sample_rate_hz: sampleRateHz,
    frame_ms: 32,
    speech_probability: speechProbability,
    endpoint_detected: speechProbability >= vadThreshold,
    endpoint_ms: estimatedSpeechMs,
    silence_tail_ms: silenceTailMs,
  }
}

function buildAudioChunkManifest(
  textPrompt: string,
  codec: 'opus' | 'pcm16',
  sampleRateHz: number,
  voiceId: string,
  locale: string,
): AudioChunkManifestEntry[] {
  const bytesPerChar = codec === 'pcm16'
    ? Math.max(64, Math.round((sampleRateHz * 2) / 25))
    : Math.max(24, Math.round(sampleRateHz / 200))
  const chunkCount = Math.max(2, Math.min(8, Math.ceil(textPrompt.length / 80)))
  const baseSlice = Math.max(1, Math.ceil(textPrompt.length / chunkCount))
  const manifest: AudioChunkManifestEntry[] = []
  for (let i = 0; i < chunkCount; i += 1) {
    const start = i * baseSlice
    const segment = textPrompt.slice(start, start + baseSlice) || textPrompt.slice(-1)
    const byteLength = Math.max(codec === 'pcm16' ? 640 : 160, segment.length * bytesPerChar)
    const chunkSha = sha256Hex(`${locale}:${voiceId}:${codec}:${sampleRateHz}:${i}:${segment}`)
    manifest.push({
      chunk_index: i,
      byte_length: byteLength,
      sha256: chunkSha,
    })
  }
  return manifest
}

export class MultilingualTtsVoiceService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F29_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F29ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }
    const parsed = F29CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid multilingual TTS voice request payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }
    const input = parsed.data
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key reused with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({
          type: F29_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_tts_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_tts_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const vad = computeVadMetadata(input.text_prompt, input.sample_rate_hz, input.vad_threshold)
    const chunks = buildAudioChunkManifest(
      input.text_prompt,
      input.codec,
      input.sample_rate_hz,
      input.voice_id,
      input.locale,
    )
    const voiceCommand = classifyVoiceCommandIntent(input.voice_command_transcript)
    const ttfaMs = Number((performance.now() - started).toFixed(3))
    const manifestDigest = sha256Hex(canonicalJson(chunks))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F29_CONTRACT,
      locale: input.locale,
      voice_id: input.voice_id,
      codec: input.codec,
      sample_rate_hz: input.sample_rate_hz,
      text_prompt_sha256: sha256Hex(input.text_prompt),
      text_prompt_length: input.text_prompt.length,
      vad_metadata: vad,
      vad_endpoint_ms: vad.endpoint_ms,
      chunk_manifest: chunks,
      chunk_count: chunks.length,
      chunk_manifest_sha256: manifestDigest,
      voice_command: voiceCommand,
      command_intent: voiceCommand.intent,
      ttfa_ms: ttfaMs,
      sla_p95_target_ms: SLA_P95_TARGET_MS,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'TTS_PROVIDER_DEGRADED_STATIC_MANIFEST' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, manifestDigest }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'TTS_PROVIDER_DEGRADED_STATIC_MANIFEST' : 'TTS_STREAM_MANIFEST_READY',
      },
    ]
    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: JSON.stringify(payload),
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.spans.emit({
      name: 'f29.voice.tts_synthesize',
      tenantId: principal.tenantId,
      durationMs: ttfaMs,
      status: degraded ? 'DEGRADED' : 'OK',
      locale: input.locale,
      codec: input.codec,
      command_intent: voiceCommand.intent,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F29_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          locale: input.locale,
          codec: input.codec,
          chunk_count: chunks.length,
          command_intent: voiceCommand.intent,
          ttfa_ms: ttfaMs,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F29ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Multilingual TTS voice session not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return {
      ok: true,
      statusCode: 200,
      record: rec,
      payload: JSON.parse(rec.payload_json) as Record<string, unknown>,
    }
  }

  updateSession(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F29ServiceResult {
    const parsed = F29UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid voice session update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Multilingual TTS voice session not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const prevVad = (prev.vad_metadata ?? {}) as Record<string, unknown>
    const prevCmd = (prev.voice_command ?? {}) as Record<string, unknown>
    const nextEndpointMs = parsed.data.vad_endpoint_ms ?? Number(prev.vad_endpoint_ms ?? prevVad.endpoint_ms ?? 0)
    const nextIntent = parsed.data.command_intent ?? String(prev.command_intent ?? prevCmd.intent ?? 'CUSTOM')

    const nextPayload: Record<string, unknown> = {
      ...prev,
      vad_endpoint_ms: nextEndpointMs,
      vad_metadata: {
        ...prevVad,
        endpoint_ms: nextEndpointMs,
      },
      command_intent: nextIntent,
      voice_command: {
        ...prevCmd,
        intent: nextIntent,
      },
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const transition = `${current.status}->${nextStatus}`
    const nextPayloadJson = JSON.stringify(nextPayload)
    const nextChecksum = computeAuditChecksum(current.audit_checksum, transition, nextPayloadJson)
    const transitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: 'SESSION_UPDATED',
      },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: nextPayloadJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      const code = updated.reason === 'VERSION_CONFLICT' ? 409 : 404
      return {
        ok: false,
        statusCode: code,
        error: createErrorEnvelope({
          code: updated.reason,
          message: `Update failed: ${updated.reason}`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F29_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          vad_endpoint_ms: nextEndpointMs,
          command_intent: nextIntent,
        },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F29ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Multilingual TTS voice session not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
