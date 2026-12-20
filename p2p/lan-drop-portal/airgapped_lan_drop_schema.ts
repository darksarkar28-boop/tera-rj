import { z } from 'zod'

export const F78_STATE_TABLE = 'tera_rj_airgapped_lan_drop_f78' as const
export const F78_EVENT_TYPE = 'com.tera_rj.r31.f78.airgapped_lan_drop.v1' as const
export const F78_CONTRACT = 'R31-F78' as const

export const F78CreateRequestSchema = z.object({
  mdns_hostname: z.string().min(3).max(128),
  peer_fingerprint: z.string().min(8).max(128),
  internet_packets_sent: z.number().int().min(0).default(0),
  throughput_mbps: z.number().min(1).max(100_000).default(920),
  firewall_blocked: z.boolean().default(false),
})

export const F78UpdateRequestSchema = z.object({
  id: z.string().min(4),
  expected_version: z.number().int().min(1),
  firewall_blocked: z.boolean().optional(),
  throughput_mbps: z.number().min(1).max(100_000).optional(),
})
