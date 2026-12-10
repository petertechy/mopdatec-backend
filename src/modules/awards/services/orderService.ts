import { pool } from "../../../db/pool";
import { awardsConfig, isTestMode } from "../config";
import { getGateway, GatewayNotConfiguredError, VerifyResult } from "../payments";
import { getNomineeForOrder, invalidateOverviewCache } from "./pollService";
import {
  checkVoteCount,
  computeAmountKobo,
  decideCredit,
  generateReference,
  isVotingOpen,
} from "./rules";

/** An error that's safe to show the voter, with the HTTP status to send it with. */
export class OrderError extends Error {
  constructor(message: string, readonly httpStatus = 400) {
    super(message);
    this.name = "OrderError";
  }
}

export type OrderStatus = "pending" | "awaiting_review" | "paid" | "failed" | "rejected" | "needs_review";

export interface CreateGatewayOrderInput {
  nomineeId: number;
  votes: number;
  voterName: string;
  voterPhone: string; // already normalised by the route
  voterEmail: string | null;
  ip: string | null;
  userAgent: string | null;
  /** Public site base URL that the gateway redirects back to after payment. */
  siteBaseUrl: string;
}

export interface CreatedGatewayOrder {
  reference: string;
  authorizationUrl: string;
  votes: number;
  amountKobo: number;
}

/**
 * Paystack requires an email, but for voters it's optional. When the voter
 * didn't give one, we pass a per-order placeholder on our own domain, so
 * Paystack's receipt email never goes to a stranger.
 */
function gatewayEmailFor(reference: string, voterEmail: string | null): string {
  if (voterEmail) return voterEmail;
  let host = "awards.mopdatecwifi.com";
  try {
    const h = awardsConfig.publicSiteUrl ? new URL(awardsConfig.publicSiteUrl).hostname : "";
    // Paystack rejects addresses on non-public hosts (awards.localhost, IPs)
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(h) && !h.endsWith(".localhost")) host = h;
  } catch {
    /* keep default */
  }
  return `voter-${reference.toLowerCase()}@${host}`;
}

/**
 * Creates a pending card-payment order and starts the gateway checkout.
 * Price, amount and vote count are all decided here, on the server. The
 * browser only says who it wants to vote for and how many votes.
 */
/**
 * The checks every new order goes through, whatever the payment method:
 * the nominee exists and is visible, voting is open right now, and the vote
 * count is valid. The amount is computed here, from the poll's own price.
 */
export async function prepareOrder(nomineeId: number, votes: unknown) {
  const nominee = await getNomineeForOrder(nomineeId);
  if (!nominee) throw new OrderError("This nominee isn't available for voting", 404);

  if (
    !isVotingOpen({
      status: nominee.pollStatus,
      votingOpensAt: nominee.votingOpensAt,
      votingClosesAt: nominee.votingClosesAt,
    })
  ) {
    throw new OrderError(new Date() < nominee.votingOpensAt ? "Voting hasn't opened yet" : "Voting has closed", 409);
  }

  const check = checkVoteCount(votes, awardsConfig.maxVotesPerOrder);
  if (!check.ok) throw new OrderError(check.error);
  return { nominee, votes: check.votes, amountKobo: computeAmountKobo(check.votes, nominee.pricePerVoteKobo) };
}

export async function createGatewayOrder(input: CreateGatewayOrderInput): Promise<CreatedGatewayOrder> {
  const { nominee, votes, amountKobo } = await prepareOrder(input.nomineeId, input.votes);
  const check = { votes };

  const gateway = getGateway(); // throws GatewayNotConfiguredError if the keys are missing
  const reference = generateReference();

  await pool.query(
    `INSERT INTO awards_orders
       (reference, poll_id, category_id, nominee_id, vote_count, unit_price_kobo, amount_kobo,
        method, gateway, status, voter_name, voter_phone, voter_email, ip_address, user_agent, is_test)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'gateway', $8, 'pending', $9, $10, $11, $12, $13, $14)`,
    [
      reference,
      nominee.pollId,
      nominee.categoryId,
      nominee.nomineeId,
      check.votes,
      nominee.pricePerVoteKobo,
      amountKobo,
      gateway.name,
      input.voterName,
      input.voterPhone,
      input.voterEmail,
      input.ip,
      input.userAgent?.slice(0, 500) ?? null,
      // Decided once, here: test-key card payments are never real money
      isTestMode(),
    ],
  );

  let authorizationUrl: string;
  try {
    const init = await gateway.initialize({
      reference,
      amountKobo,
      email: gatewayEmailFor(reference, input.voterEmail),
      callbackUrl: `${input.siteBaseUrl}/payment/complete`,
      metadata: {
        module: "awards",
        orderReference: reference,
        nominee: nominee.fullName,
        category: nominee.categoryName,
        votes: check.votes,
      },
    });
    authorizationUrl = init.authorizationUrl;
  } catch (err: any) {
    await pool.query(
      `UPDATE awards_orders SET status = 'failed', failure_reason = 'initialize_failed', updated_at = now()
       WHERE reference = $1 AND status = 'pending'`,
      [reference],
    );
    console.error(`[awards] gateway initialize failed for ${reference}:`, err?.message || err);
    throw new OrderError("We couldn't start the payment. Please try again in a moment.", 502);
  }

  await pool.query(`UPDATE awards_orders SET authorization_url = $1, updated_at = now() WHERE reference = $2`, [
    authorizationUrl,
    reference,
  ]);

  return { reference, authorizationUrl, votes: check.votes, amountKobo };
}

export async function logPaymentEvent(e: {
  gateway: string;
  kind: "webhook" | "verify";
  eventType: string | null;
  reference: string | null;
  signatureValid: boolean | null;
  payload: unknown;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO awards_payment_events (gateway, kind, event_type, reference, signature_valid, payload)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [e.gateway, e.kind, e.eventType, e.reference, e.signatureValid, e.payload == null ? null : JSON.stringify(e.payload)],
    );
  } catch (err: any) {
    // Logging must never block crediting
    console.error("[awards] failed to log payment event:", err?.message || err);
  }
}

// Limits how often a single reference hits the gateway's verify API. The
// "confirming payment" screen polls every few seconds, and the webhook,
// the poller and the reconciler can all ask about the same order at the
// same moment.
const MIN_VERIFY_INTERVAL_MS = 4_000;
const lastVerifyAt = new Map<string, number>();

function verifyThrottled(reference: string, force: boolean): boolean {
  const now = Date.now();
  const last = lastVerifyAt.get(reference);
  if (!force && last && now - last < MIN_VERIFY_INTERVAL_MS) return true;
  lastVerifyAt.set(reference, now);
  if (lastVerifyAt.size > 5_000) {
    for (const [ref, at] of lastVerifyAt) if (now - at > 60_000) lastVerifyAt.delete(ref);
  }
  return false;
}

/**
 * Asks the gateway whether this order was paid, and credits the votes if
 * so. Called by the webhook, by the voter's "confirming payment" screen, and
 * by the background reconciler. It's safe to call any number of times, from
 * any number of places at once:
 *  - the verify call happens outside the transaction (no lock held across the network)
 *  - the order row is then locked (FOR UPDATE) and its status re-read
 *  - the decision (rules.decideCredit) is made on the locked row
 *  - awards_votes.order_id is UNIQUE, so even a bug can't count an order twice
 *
 * `force` skips the per-reference throttle (used by the signed webhook).
 */
export async function confirmGatewayOrder(reference: string, opts: { force?: boolean } = {}): Promise<OrderStatus | null> {
  const { rows } = await pool.query(`SELECT id, status, method, gateway, voided_at FROM awards_orders WHERE reference = $1`, [reference]);
  if (!rows.length) return null;
  const pre = rows[0];
  if (pre.method !== "gateway") return pre.status;
  // Cleared test orders are finished for good. Never verify or credit them again.
  if (pre.voided_at) return pre.status;
  if (pre.status !== "pending" && pre.status !== "failed") return pre.status;
  if (verifyThrottled(reference, !!opts.force)) return pre.status;

  let verify: VerifyResult;
  const gateway = getGateway(pre.gateway);
  try {
    verify = await gateway.verify(reference);
  } catch (err: any) {
    if (err instanceof GatewayNotConfiguredError) throw err;
    // The gateway is unreachable or rate-limiting us. Leave the order as it
    // is; the next poll, webhook or reconcile pass will try again.
    console.error(`[awards] verify failed for ${reference}:`, err?.message || err);
    return pre.status;
  }
  // Store a verify response only when the gateway's answer for this order
  // changes. Unpaid orders are re-checked every few minutes for up to 72h,
  // and storing every identical "abandoned" reply filled the database.
  const lastLogged = await pool.query(
    `SELECT event_type FROM awards_payment_events
     WHERE reference = $1 AND kind = 'verify' ORDER BY id DESC LIMIT 1`,
    [reference],
  );
  if (lastLogged.rows[0]?.event_type !== verify.status) await logPaymentEvent({
    gateway: gateway.name,
    kind: "verify",
    eventType: verify.status,
    reference,
    signatureValid: null,
    payload: verify.raw,
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      `SELECT o.id, o.reference, o.status, o.amount_kobo, o.vote_count, o.poll_id, o.category_id, o.nominee_id,
              o.voided_at, p.voting_closes_at
       FROM awards_orders o JOIN awards_polls p ON p.id = o.poll_id
       WHERE o.reference = $1 FOR UPDATE OF o`,
      [reference],
    );
    const o = locked.rows[0];
    // Re-checked under the lock: the order may have been cleared while we were talking to the gateway
    if (o.voided_at) {
      await client.query("COMMIT");
      return o.status;
    }
    const decision = decideCredit(
      { reference: o.reference, status: o.status, amountKobo: Number(o.amount_kobo) },
      verify,
      new Date(o.voting_closes_at),
    );

    let finalStatus: OrderStatus = o.status;
    const gatewayFields = [verify.gatewayTransactionId, verify.amountKobo, verify.currency, verify.paidAt];

    if (decision.action === "credit") {
      await client.query(
        `UPDATE awards_orders
         SET status = 'paid', failure_reason = NULL, gateway_transaction_id = $2, gateway_amount_kobo = $3,
             gateway_currency = $4, paid_at = COALESCE($5, now()), updated_at = now()
         WHERE id = $1`,
        [o.id, ...gatewayFields],
      );
      await client.query(
        `INSERT INTO awards_votes (order_id, poll_id, category_id, nominee_id, votes, source)
         VALUES ($1, $2, $3, $4, $5, 'gateway')
         ON CONFLICT (order_id) DO NOTHING`,
        [o.id, o.poll_id, o.category_id, o.nominee_id, o.vote_count],
      );
      finalStatus = "paid";
    } else if (decision.action === "fail") {
      await client.query(
        `UPDATE awards_orders SET status = 'failed', failure_reason = 'gateway_reported_failed', updated_at = now() WHERE id = $1`,
        [o.id],
      );
      finalStatus = "failed";
    } else if (decision.action === "needs_review") {
      await client.query(
        `UPDATE awards_orders
         SET status = 'needs_review', failure_reason = $2, gateway_transaction_id = $3, gateway_amount_kobo = $4,
             gateway_currency = $5, paid_at = $6, updated_at = now()
         WHERE id = $1`,
        [o.id, decision.reason, ...gatewayFields],
      );
      console.warn(`[awards] order ${reference} needs admin review: ${decision.reason}`);
      finalStatus = "needs_review";
    }

    await client.query("COMMIT");
    if (decision.action === "credit") invalidateOverviewCache();
    return finalStatus;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface PublicOrderStatus {
  reference: string;
  status: OrderStatus;
  method: "gateway" | "bank_transfer";
  votes: number;
  amountKobo: number;
  nominee: { slug: string; fullName: string; photoUrl: string | null };
  categoryName: string;
  createdAt: string;
  /** Bank transfer only: how many receipts the voter has uploaded */
  receiptCount: number;
  /** Bank transfer only, after rejection: why (shown to the voter) */
  reviewNote: string | null;
}

/**
 * What the voter's own status page sees. Deliberately leaves out the
 * voter's phone and email: anyone holding a reference can open this.
 */
export async function getPublicOrderStatus(reference: string): Promise<PublicOrderStatus | null> {
  const { rows } = await pool.query(
    `SELECT o.reference, o.status, o.method, o.vote_count, o.amount_kobo, o.created_at, o.review_note, o.voided_at,
            (SELECT count(*)::int FROM awards_receipts r WHERE r.order_id = o.id) AS receipt_count,
            n.slug, n.full_name, n.photo_url, c.name AS category_name
     FROM awards_orders o
     JOIN awards_nominees n ON n.id = o.nominee_id
     JOIN awards_categories c ON c.id = o.category_id
     WHERE o.reference = $1`,
    [reference],
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    reference: r.reference,
    // A cleared test order no longer counts, so don't show it as paid
    status: r.voided_at ? "failed" : r.status,
    method: r.method,
    votes: r.vote_count,
    amountKobo: Number(r.amount_kobo),
    nominee: { slug: r.slug, fullName: r.full_name, photoUrl: r.photo_url },
    categoryName: r.category_name,
    createdAt: new Date(r.created_at).toISOString(),
    receiptCount: r.receipt_count,
    reviewNote: r.voided_at ? "This was a test payment and was cleared before real voting began." : r.status === "rejected" ? r.review_note : null,
  };
}

// Background safety net: catches orders where the voter paid but then closed
// the tab AND the webhook never arrived (it can be lost during a backend
// restart). Every few minutes it re-verifies recent pending card orders.
const RECONCILE_EVERY_MS = 3 * 60 * 1000;
let reconcileTimer: NodeJS.Timeout | null = null;

async function reconcilePendingOrders(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT reference FROM awards_orders
     WHERE method = 'gateway' AND voided_at IS NULL
       AND (
         (status = 'pending' AND created_at > now() - interval '48 hours')
         -- closed off below after 24h, but keep checking for a late payment
         OR (status = 'failed' AND failure_reason = 'abandoned' AND created_at > now() - interval '72 hours')
       )
       AND created_at < now() - interval '2 minutes'
     -- Pending first, newest first. With the old oldest-first LIMIT 50,
     -- 116 waiting orders meant recent payments were never rechecked
     -- (16 paid orders went uncounted on 2026-12-10).
     ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 200`,
  );
  for (const r of rows) {
    try {
      await confirmGatewayOrder(r.reference);
    } catch (err: any) {
      if (err instanceof GatewayNotConfiguredError) return;
      console.error(`[awards] reconcile failed for ${r.reference}:`, err?.message || err);
    }
  }

  // Close off checkouts nobody paid for within 24h (Paystack keeps calling
  // them 'abandoned'). This is safe even if one is paid later: a 'failed'
  // order can still be credited by the webhook or the status page (see
  // rules.decideCredit), so no real payment is ever lost by this.
  await pool.query(
    `UPDATE awards_orders SET status = 'failed', failure_reason = 'abandoned', updated_at = now()
     WHERE method = 'gateway' AND status = 'pending' AND voided_at IS NULL AND created_at < now() - interval '24 hours'`,
  );
}

export function startAwardsReconciler(): void {
  if (reconcileTimer) return;
  let running = false;
  reconcileTimer = setInterval(() => {
    // A 200-order pass can outlast the interval; never run two at once
    if (running) return;
    running = true;
    reconcilePendingOrders()
      .catch((err) => console.error("[awards] reconcile pass failed:", err?.message || err))
      .finally(() => { running = false; });
  }, RECONCILE_EVERY_MS);
  reconcileTimer.unref();
}
