import { pool } from "../db/pool";

// Nightly cleanup that keeps the database inside Supabase's free-plan
// 500 MB limit. usage_snapshots is the only table that grows on its own
// (one row per live session whenever its usage changes), so rows older than
// USAGE_SNAPSHOT_RETENTION_DAYS are deleted. Only the usage-detail view
// reads them; a voucher's real usage total lives on the vouchers row and
// is never touched here.
//
// Rows are deleted in batches so the table is never locked for long and the
// usage poller keeps writing while this runs. Plain autovacuum then reuses
// the freed space, so the table stops growing instead of shrinking on disk.
export const USAGE_SNAPSHOT_RETENTION_DAYS = 90;
const BATCH_SIZE = 10_000;
const RUN_AT_UTC_HOUR = 2; // 03:00 in Lagos (WAT, UTC+1): quietest time on the network
const DAY_MS = 24 * 60 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;

export async function pruneOldUsageSnapshots(): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await pool.query(
      `DELETE FROM usage_snapshots
       WHERE id IN (
         SELECT id FROM usage_snapshots
         WHERE recorded_at < now() - make_interval(days => $1)
         ORDER BY id LIMIT $2
       )`,
      [USAGE_SNAPSHOT_RETENTION_DAYS, BATCH_SIZE],
    );
    total += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < BATCH_SIZE) return total;
  }
}

/** Milliseconds from `now` until the next RUN_AT_UTC_HOUR:00 UTC. Pure, for tests. */
export function msUntilNextRun(now: Date): number {
  const next = new Date(now);
  next.setUTCHours(RUN_AT_UTC_HOUR, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

async function runOnce(): Promise<void> {
  try {
    const deleted = await pruneOldUsageSnapshots();
    console.log(`[retentionService] deleted ${deleted} usage snapshots older than ${USAGE_SNAPSHOT_RETENTION_DAYS} days`);
  } catch (err: any) {
    console.error("[retentionService] cleanup failed:", err?.message || err);
  }
}

function scheduleNext(): void {
  timer = setTimeout(() => {
    runOnce().finally(scheduleNext);
  }, msUntilNextRun(new Date()));
  timer.unref();
}

export function startRetentionCron(): void {
  if (timer) return; // already running
  scheduleNext();
  console.log(`[retentionService] nightly cleanup scheduled for ${String(RUN_AT_UTC_HOUR).padStart(2, "0")}:00 UTC (keeps ${USAGE_SNAPSHOT_RETENTION_DAYS} days of usage snapshots)`);
}
