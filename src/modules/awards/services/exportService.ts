import { pool } from "../../../db/pool";
import { toCsv } from "./contentRules";

const naira = (kobo: unknown) => (Number(kobo) / 100).toFixed(2);
const wat = (d: unknown) =>
  d ? new Date(d as string).toLocaleString("en-GB", { timeZone: "Africa/Lagos", hour12: false }).replace(",", "") : "";

/**
 * Vote totals per nominee, ranked within each category. Built from the
 * vote ledger (awards_votes), the same source the public leaderboard uses,
 * so the two can never disagree.
 */
export async function votesCsv(): Promise<string> {
  const { rows } = await pool.query(`
    WITH totals AS (
      SELECT n.id, c.sort_order AS cat_order, c.name AS category, n.full_name, n.business_name, n.active,
             COALESCE(sum(v.votes), 0)::bigint AS votes,
             COALESCE(sum(v.votes) FILTER (WHERE v.source = 'gateway'), 0)::bigint AS card_votes,
             COALESCE(sum(v.votes) FILTER (WHERE v.source = 'bank_transfer_approval'), 0)::bigint AS transfer_votes,
             count(v.id)::int AS paid_orders,
             COALESCE(sum(o.amount_kobo), 0)::bigint AS amount_kobo
      FROM awards_nominees n
      JOIN awards_categories c ON c.id = n.category_id
      JOIN awards_polls p ON p.id = c.poll_id
      LEFT JOIN awards_votes v ON v.nominee_id = n.id
      LEFT JOIN awards_orders o ON o.id = v.order_id
      WHERE p.id = (SELECT id FROM awards_polls ORDER BY id DESC LIMIT 1)
      GROUP BY n.id, c.sort_order, c.name
    )
    SELECT *, rank() OVER (PARTITION BY category ORDER BY votes DESC) AS rank
    FROM totals ORDER BY cat_order, votes DESC, full_name`);
  return toCsv(
    ["Category", "Rank", "Nominee", "Full name / subtitle", "Total votes", "Card votes", "Transfer votes", "Paid orders", "Amount (NGN)", "Visible"],
    rows.map((r) => [
      r.category,
      r.rank,
      r.full_name,
      r.business_name,
      r.votes,
      r.card_votes,
      r.transfer_votes,
      r.paid_orders,
      naira(r.amount_kobo),
      r.active ? "yes" : "no",
    ]),
  );
}

/** Every order, whatever its status: the payment record for reconciliation against Paystack and the bank statement. */
export async function ordersCsv(): Promise<string> {
  const { rows } = await pool.query(`
    SELECT o.*, n.full_name AS nominee, c.name AS category,
           (SELECT count(*) FROM awards_receipts r WHERE r.order_id = o.id)::int AS receipts
    FROM awards_orders o
    JOIN awards_nominees n ON n.id = o.nominee_id
    JOIN awards_categories c ON c.id = o.category_id
    ORDER BY o.created_at`);
  return toCsv(
    [
      "Reference", "Created (WAT)", "Status", "Method", "Gateway", "Votes", "Amount (NGN)", "Nominee", "Category",
      "Voter name", "Voter phone", "Voter email", "Payer account name", "Bank alert reference", "Gateway transaction ID",
      "Gateway amount (NGN)", "Paid/approved (WAT)", "Reviewed by", "Reviewed (WAT)", "Review note", "Problem", "Receipts", "Test payment (no real money)", "Test votes cleared (WAT)",
    ],
    rows.map((r) => [
      r.reference, wat(r.created_at), r.status, r.method, r.gateway, r.vote_count, naira(r.amount_kobo), r.nominee, r.category,
      r.voter_name, r.voter_phone, r.voter_email, r.payer_name, r.bank_reference, r.gateway_transaction_id,
      r.gateway_amount_kobo == null ? "" : naira(r.gateway_amount_kobo), wat(r.paid_at), r.reviewed_by, wat(r.reviewed_at),
      r.review_note, r.failure_reason, r.receipts, r.is_test ? "yes" : "no", wat(r.voided_at),
    ]),
  );
}
