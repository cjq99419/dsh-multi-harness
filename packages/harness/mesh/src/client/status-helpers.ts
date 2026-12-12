/**
 * Client-safe status helpers shared between Mesh UI components.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/status-helpers
 */

import type { MeshDispatchStatus } from '../types.ts'

/** Active Dispatch states whose worker has not yet settled or stopped. */
export const ACTIVE_DISPATCH_STATUSES_CLIENT = new Set<MeshDispatchStatus>([
  'starting',
  'running',
  'waiting_approval',
  'asking',
])
