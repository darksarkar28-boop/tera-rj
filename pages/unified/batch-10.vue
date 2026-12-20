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
    id: 'R31-F46',
    title: 'Local WASM-FFmpeg Transcoder & Compressor',
    endpoint: '/api/v2/tera_rj/local-wasm-ffmpeg-video-audio-transcoder-compressor',
    samplePayload: {
      input_filename: 'clip-4k.mp4',
      input_codec: 'h264',
      output_codec: 'av1',
      duration_seconds: 120,
      target_bitrate_kbps: 1800,
      webcodecs_gpu: true,
      coop_coep_isolated: true,
    },
  },
  {
    id: 'R31-F47',
    title: 'Zero-Upload Remote ZIP/TAR/7z Selective Archive Peek',
    endpoint: '/api/v2/tera_rj/zero-upload-remote-zip-tar-7z-selective-archive-peek',
    samplePayload: {
      archive_url: 'https://cdn.example.com/releases/bundle-20gb.zip',
      archive_format: 'zip',
      total_archive_bytes: 21474836480,
      solid_archive: false,
      selected_paths: ['docs/README.md'],
      central_dir_latency_ms: 145,
    },
  },
  {
    id: 'R31-F48',
    title: 'Batch Image/AVIF/WebP/SVG Optimizer & EXIF Scrubber',
    endpoint: '/api/v2/tera_rj/batch-image-avif-webp-svg-optimizer-exif-scrubber',
    samplePayload: {
      filename: 'field-photo.jpeg',
      source_format: 'jpeg',
      target_format: 'avif',
      input_bytes: 4194304,
      exif_fields_detected: ['GPSLatitude', 'GPSLongitude', 'IPTCByline'],
      strip_gps: true,
      strip_iptc: true,
      scrub_latency_ms: 42,
    },
  },
  {
    id: 'R31-F49',
    title: 'Cloud-Burst Conversion Fallback (>2GB Media)',
    endpoint: '/api/v2/tera_rj/cloud-burst-conversion-fallback-over-2gb-media',
    samplePayload: {
      source_filename: 'master-grade.mov',
      source_size_bytes: 3221225472,
      source_codec: 'prores',
      output_codec: 'h264',
      duration_minutes: 45,
      auto_delete_minutes: 15,
    },
  },
  {
    id: 'R31-F50',
    title: 'Browser Subtitle, Waveform & Audio-Stem Utility',
    endpoint: '/api/v2/tera_rj/browser-subtitle-waveform-audio-stem-utility',
    samplePayload: {
      media_title: 'keynote-episode-10',
      subtitle_format: 'srt',
      language: 'en',
      duration_seconds: 600,
      trim_start_seconds: 0,
      trim_end_seconds: 300,
      stem_mode: 'vocals',
      r10_online: true,
      cue_count: 42,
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
      <h1 class="text-2xl font-semibold">tera-rj Batch 10 Console (R31-F46 – R31-F50)</h1>
      <p class="text-sm text-gray-600">
        Authenticated CRUD workspace for WASM transcoding, remote archive peek, EXIF scrubbing, cloud-burst fallback, and subtitle/stem utilities.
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
