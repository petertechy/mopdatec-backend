import { pool } from "../../../db/pool";
import { logAction } from "../../../services/auditService";
import { OrderError } from "./orderService";
import { invalidateOverviewCache } from "./pollService";
import { checkReview, normalizeBankReference } from "./rules";

export interface AdminOrder {
  id: number;
  reference: string;
  status: string;
  method: "gateway" | "bank_transfer";
  gateway: string | null;
  votes: number;
  amountKobo: number;
  nominee: { id: number; fullName: string; slug: string };
  categoryName: string;
  voterName: string;
  voterPhone: string;
  voterEmail: string | null;
  payerName: string | null;
  bankReference: string | null;
  failureReason: string | null;
  gatewayAmountKobo: number | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  paidAt: string | null;
  createdAt: string;
  /** Card order made on test keys (never real money) */
  isTest: boolean;
  /** Set when the test order was cleared; its votes no longer count */
  voidedAt: string | null;
  voidedBy: string | null;
  receipts: { id: number; mimeType: string; sizeBytes: number; uploadedAt: string }[];
}

const SELECT_ORDER = `
  SELECT o.*, n.full_name, n.slug, c.name AS category_name,
         COALESCE((SELECT json_agg(json_build_object('id', r.id, 'mimeType', r.mime_type, 'sizeBytes', r.size_bytes, 'uploadedAt', r.uploaded_at) ORDER BY r.id)
                   FROM awards_receipts r WHERE r.order_id = o.id), '[]') AS receipts
  FROM awards_orders o
  JOIN awards_nominees n ON n.id = o.nominee_id
  JOIN awards_categories c ON c.id = o.category_id`;

function mapOrder(r: any): AdminOrder {
  const iso = (d: any) => (d ? new Date(d).toISOString() : null);
  return {
    id: Number(r.id),
    reference: r.reference,
    status: r.status,
    method: r.method,
    gateway: r.gateway,
    votes: r.vote_count,
    amountKobo: Number(r.amount_kobo),
    nominee: { id: r.nominee_id, fullName: r.full_name, slug: r.slug },
    categoryName: r.category_name,
    voterName: r.voter_name,
    voterPhone: r.voter_phone,
    voterEmail: r.voter_email,
    payerName: r.payer_name,
    bankReference: r.bank_reference,
    failureReason: r.failure_reason,
    gatewayAmountKobo: r.gateway_amount_kobo == null ? null : Number(r.gateway_amount_kobo),
    reviewedBy: r.reviewed_by,
    reviewedAt: iso(r.reviewed_at),
    reviewNote: r.review_note,
    paidAt: iso(r.paid_at),
    createdAt: iso(r.created_at)!,
    isTest: r.is_test,
    voidedAt: iso(r.voided_at),
    voidedBy: r.voided_by,
    receipts: (r.receipts || []).map((x: any) => ({ ...x, id: Number(x.id), uploadedAt: new Date(x.uploadedAt).toISOString() })),
  };
}

export interface ListOrdersQuery {
  status?: string;
  method?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export async function listOrders(q: ListOrdersQuery): Promise<{ orders: AdminOrder[]; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.status) {
    params.push(q.status);
    where.push(`o.status = $${params.length}`);
  }
  if (q.method) {
    params.push(q.method);
    where.push(`o.method = $${params.length}`);
  }
  if (q.search) {
    params.push(`%${q.search.trim()}%`);
    const p = `$${params.length}`;
    where.push(`(o.reference ILIKE ${p} OR o.voter_name ILIKE ${p} OR o.voter_phone ILIKE ${p} OR o.payer_name ILIKE ${p} OR n.full_name ILIKE ${p} OR o.bank_reference ILIKE ${p})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(q.limit || 50, 1), 200);
  const offset = Math.max(q.offset || 0, 0);

  const [rows, count] = await Promise.all([
    pool.query(`${SELECT_ORDER} ${whereSql} ORDER BY o.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params),
    pool.query(`SELECT count(*)::int AS n FROM awards_orders o JOIN awards_nominees n ON n.id = o.nominee_id ${whereSql}`, params),
  ]);
  return { orders: rows.rows.map(mapOrder), total: count.rows[0].n };
}

export async function getOrder(reference: string): Promise<AdminOrder | null> {
  const { rows } = await pool.query(`${SELECT_ORDER} WHERE o.reference = $1`, [reference]);
  return rows.length ? mapOrder(rows[0]) : null;
}

export async function getReceipt(id: number): Promise<{ mimeType: string; content: Buffer } | null> {
  const { rows } = await pool.query(`SELECT mime_type, content FROM awards_receipts WHERE id = $1`, [id]);
  return rows.length ? { mimeType: rows[0].mime_type, content: rows[0].content } : null;
}

export async function orderSummary() {
  const { rows } = await pool.query(`
    SELECT
      count(*) FILTER (WHERE status = 'awaiting_review')::int AS awaiting_review,
      count(*) FILTER (WHERE status = 'needs_review')::int AS needs_review,
      count(*) FILTER (WHERE status = 'paid')::int AS paid_orders,
      COALESCE(sum(vote_count) FILTER (WHERE status = 'paid'), 0)::bigint AS paid_votes,
      -- Revenue is REAL money only: test-key card payments are excluded (votes above still include them, matching the leaderboard)
      COALESCE(sum(amount_kobo) FILTER (WHERE status = 'paid' AND NOT is_test), 0)::bigint AS paid_kobo,
      COALESCE(sum(amount_kobo) FILTER (WHERE status = 'paid' AND method = 'gateway' AND NOT is_test), 0)::bigint AS card_kobo,
      COALESCE(sum(amount_kobo) FILTER (WHERE status = 'paid' AND method = 'bank_transfer'), 0)::bigint AS transfer_kobo
    FROM awards_orders WHERE voided_at IS NULL`);
  const t = await pool.query(`
    SELECT count(*)::int AS orders, COALESCE(sum(v.votes), 0)::bigint AS votes
    FROM awards_orders o LEFT JOIN awards_votes v ON v.order_id = o.id
    WHERE o.is_test AND o.voided_at IS NULL`);
  const r = rows[0];
  return {
    awaitingReview: r.awaiting_review,
    needsReview: r.needs_review,
    paidOrders: r.paid_orders,
    paidVotes: Number(r.paid_votes),
    paidKobo: Number(r.paid_kobo),
    cardKobo: Number(r.card_kobo),
    transferKobo: Number(r.transfer_kobo),
    // Test-card orders not yet cleared, and the votes they put on the leaderboard
    testOrders: t.rows[0].orders,
    testVotes: Number(t.rows[0].votes),
  };
}

/**
 * Approves a bank transfer after the admin has checked the money really
 * arrived. The admin must type in the bank alert's transaction reference,
 * which is UNIQUE across all orders, so one transfer can never approve two
 * orders. The status change and the vote ledger row are written in one
 * transaction, and the whole action is audit-logged.
 */
export async function approveBankTransfer(reference: string, adminUsername: string, bankReferenceInput: string, note: string | null): Promise<AdminOrder> {
  const bankReference = normalizeBankReference(bankReferenceInput);
  if (!bankReference) throw new OrderError("Enter the transaction reference from the bank alert (6 to 64 letters or numbers)");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT * FROM awards_orders WHERE reference = $1 FOR UPDATE`, [reference]);
    if (!rows.length) throw new OrderError("Order not found", 404);
    const o = rows[0];
    const check = checkReview(o, "approve");
    if (!check.ok) throw new OrderError(check.error, check.httpStatus);

    const clash = await client.query(
      `SELECT reference FROM awards_orders WHERE lower(bank_reference) = lower($1) AND id <> $2`,
      [bankReference, o.id],
    );
    if (clash.rows.length) {
      throw new OrderError(`That bank reference was already used to approve order ${clash.rows[0].reference}. One transfer can only approve one order.`, 409);
    }

    await client.query(
      `UPDATE awards_orders
       SET status = 'paid', bank_reference = $2, paid_at = now(), reviewed_by = $3, reviewed_at = now(),
           review_note = $4, failure_reason = NULL, updated_at = now()
       WHERE id = $1`,
      [o.id, bankReference, adminUsername, note],
    );
    await client.query(
      `INSERT INTO awards_votes (order_id, poll_id, category_id, nominee_id, votes, source, credited_by)
       VALUES ($1, $2, $3, $4, $5, 'bank_transfer_approval', $6)
       ON CONFLICT (order_id) DO NOTHING`,
      [o.id, o.poll_id, o.category_id, o.nominee_id, o.vote_count, adminUsername],
    );
    await client.query("COMMIT");
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (err?.code === "23505") throw new OrderError("That bank reference was already used to approve another order", 409);
    throw err;
  } finally {
    client.release();
  }

  invalidateOverviewCache();
  const order = (await getOrder(reference))!;
  await logAction(adminUsername, "awards_transfer_approved", {
    reference,
    bankReference,
    votes: order.votes,
    amountKobo: order.amountKobo,
    nominee: order.nominee.fullName,
    note,
  });
  return order;
}

export async function rejectBankTransfer(reference: string, adminUsername: string, reason: string): Promise<AdminOrder> {
  const why = reason.trim();
  if (why.length < 3) throw new OrderError("Please give a reason. The voter will see it.");

  const { rows } = await pool.query(
    `UPDATE awards_orders
     SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3, updated_at = now()
     WHERE reference = $1 AND method = 'bank_transfer' AND status IN ('pending', 'awaiting_review')
     RETURNING id`,
    [reference, adminUsername, why.slice(0, 500)],
  );
  if (!rows.length) {
    const current = await getOrder(reference);
    if (!current) throw new OrderError("Order not found", 404);
    const check = checkReview(current, "reject");
    throw new OrderError(check.ok ? "This order can't be rejected right now" : check.error, 409);
  }
  const order = (await getOrder(reference))!;
  await logAction(adminUsername, "awards_transfer_rejected", {
    reference,
    reason: why,
    votes: order.votes,
    amountKobo: order.amountKobo,
    nominee: order.nominee.fullName,
  });
  return order;
}

/**
 * "Clear test card votes": removes every vote that came from a card payment
 * made on TEST keys (is_test), which were never real money. Bank transfers
 * are never touched, because they're real money even during testing. The
 * orders themselves are kept, marked voided, so the history stays complete,
 * and confirmGatewayOrder refuses to ever credit them again. Safe to run at
 * any time, including after going live: live-key orders are never is_test.
 */
export async function clearTestVotes(adminUsername: string): Promise<{ orders: number; votes: number }> {
  const client = await pool.connect();
  let result: { orders: number; votes: number };
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id FROM awards_orders WHERE is_test AND method = 'gateway' AND voided_at IS NULL FOR UPDATE`,
    );
    const ids = rows.map((r) => r.id);
    let votes = 0;
    if (ids.length) {
      const del = await client.query(`DELETE FROM awards_votes WHERE order_id = ANY($1::bigint[]) RETURNING votes`, [ids]);
      votes = del.rows.reduce((sum, r) => sum + Number(r.votes), 0);
      await client.query(
        `UPDATE awards_orders SET voided_at = now(), voided_by = $2, updated_at = now() WHERE id = ANY($1::bigint[])`,
        [ids, adminUsername],
      );
    }
    await client.query("COMMIT");
    result = { orders: ids.length, votes };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  invalidateOverviewCache();
  await logAction(adminUsername, "awards_test_votes_cleared", result);
  return result;
}
