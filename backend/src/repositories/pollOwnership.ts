import type { Prisma } from "@prisma/client";
import { PollLockLostError } from "../utils/errors.js";

export interface PollFence {
  runToken: string;
  leaseMs: number;
  now: Date;
  nowFn?: () => Date;
}

export function resolvePollFenceNow(fence?: {
  now?: Date;
  nowFn?: () => Date;
}): Date {
  if (fence?.nowFn) {
    return fence.nowFn();
  }
  return fence?.now ?? new Date();
}

/**
 * Locks the tenant's poll checkpoint row in SHARE mode and verifies that the
 * caller still owns a non-expired polling lease inside the current transaction.
 *
 * Poll checkpoint stealing/updating takes an exclusive row lock, so it cannot
 * commit between this check and the transaction's side effects committing.
 * Callers must keep this transaction DB-only and short.
 */
export async function lockAndVerifyPollOwnership(
  tx: Prisma.TransactionClient,
  params: {
    tenantId: string;
    runToken: string;
    now: Date;
    leaseMs: number;
  }
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string; updatedAt: Date | string }>>`
    SELECT "id", "updated_at" AS "updatedAt"
    FROM "poll_checkpoints"
    WHERE "tenant_id" = CAST(${params.tenantId} AS uuid)
      AND "status" = 'running'
      AND "run_token" = CAST(${params.runToken} AS uuid)
    FOR SHARE
  `;
  const row = rows[0];
  if (!row) {
    throw new PollLockLostError("Poll checkpoint lock lost; stale worker must stop");
  }
  const updatedAt =
    row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt);
  const cutoffMs = params.now.getTime() - params.leaseMs;
  if (Number.isNaN(updatedAt.getTime()) || updatedAt.getTime() < cutoffMs) {
    throw new PollLockLostError(
      "Poll checkpoint lease expired; stale worker must stop"
    );
  }
}
