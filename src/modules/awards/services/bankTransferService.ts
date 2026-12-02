import crypto from "crypto";
import { pool } from "../../../db/pool";
import { awardsConfig } from "../config";
import { OrderError, prepareOrder } from "./orderService";
import { canAttachReceipt, detectReceiptType, generateReference, MAX_RECEIPT_BYTES } from "./rules";

export interface CreateBankTransferInput {
  nomineeId: number;
  votes: number;
  voterName: string;
  voterPhone: string;
  voterEmail: string | null;
  ip: string | null;
  userAgent: string | null;
}

export interface CreatedBankTransferOrder {
  reference: string;
  votes: number;
  amountKobo: number;
  bank: { bankName: string; accountNumber: string; accountName: string };
}

export function bankTransferEnabled(): boolean {
  return awardsConfig.bankTransferEnabled && !!awardsConfig.bankTransfer.accountNumber;
}

/**
 * Creates a 'pending' bank-transfer order. The voter then sends exactly
 * amountKobo to the account shown, with the reference as the narration, and
 * uploads a receipt. Votes are counted only when an admin approves it (see
 * adminOrderService.approveBankTransfer).
 */
export async function createBankTransferOrder(input: CreateBankTransferInput): Promise<CreatedBankTransferOrder> {
  if (!bankTransferEnabled()) throw new OrderError("Bank transfer isn't available right now", 503);
  const { nominee, votes, amountKobo } = await prepareOrder(input.nomineeId, input.votes);
  const reference = generateReference();

  await pool.query(
    `INSERT INTO awards_orders
       (reference, poll_id, category_id, nominee_id, vote_count, unit_price_kobo, amount_kobo,
        method, status, voter_name, voter_phone, voter_email, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'bank_transfer', 'pending', $8, $9, $10, $11, $12)`,
    [
      reference,
      nominee.pollId,
      nominee.categoryId,
      nominee.nomineeId,
      votes,
      nominee.pricePerVoteKobo,
      amountKobo,
      input.voterName,
      input.voterPhone,
      input.voterEmail,
      input.ip,
      input.userAgent?.slice(0, 500) ?? null,
    ],
  );

  return { reference, votes, amountKobo, bank: { ...awardsConfig.bankTransfer } };
}

export interface AttachReceiptResult {
  status: "awaiting_review";
  receiptCount: number;
}

/**
 * Stores a receipt for a bank-transfer order and moves it to
 * 'awaiting_review'. The file type is detected from its bytes. A file that
 * has already been attached to a different order is refused. Re-uploading
 * the same file to the same order is harmless and does nothing.
 */
export async function attachReceipt(
  reference: string,
  file: Buffer,
  payerName: string | null,
  ip: string | null,
): Promise<AttachReceiptResult> {
  if (!file.length) throw new OrderError("Please choose your receipt file");
  if (file.length > MAX_RECEIPT_BYTES) throw new OrderError("That file is too large. The limit is 5 MB.", 413);
  const mime = detectReceiptType(file);
  if (!mime) throw new OrderError("Please upload a photo or screenshot (JPG, PNG or WebP) or a PDF of your receipt");

  const sha256 = crypto.createHash("sha256").update(file).digest("hex");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, method, status FROM awards_orders WHERE reference = $1 FOR UPDATE`,
      [reference],
    );
    if (!rows.length) throw new OrderError("Order not found", 404);
    const order = rows[0];
    if (!canAttachReceipt(order)) {
      throw new OrderError(
        order.status === "paid"
          ? "This order is already confirmed, so no receipt is needed"
          : order.status === "rejected"
            ? "This order was rejected. Please start a new vote."
            : "A receipt can't be added to this order",
        409,
      );
    }

    const existing = await client.query(`SELECT order_id FROM awards_receipts WHERE sha256 = $1`, [sha256]);
    if (existing.rows.length && String(existing.rows[0].order_id) !== String(order.id)) {
      throw new OrderError("This receipt has already been used for another order. Please upload the receipt for this payment.", 409);
    }
    if (!existing.rows.length) {
      await client.query(
        `INSERT INTO awards_receipts (order_id, sha256, mime_type, size_bytes, content, uploaded_ip)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [order.id, sha256, mime, file.length, file, ip],
      );
    }

    await client.query(
      `UPDATE awards_orders
       SET status = 'awaiting_review', payer_name = COALESCE($2, payer_name), updated_at = now()
       WHERE id = $1`,
      [order.id, payerName],
    );
    const count = await client.query(`SELECT count(*)::int AS n FROM awards_receipts WHERE order_id = $1`, [order.id]);
    await client.query("COMMIT");
    return { status: "awaiting_review", receiptCount: count.rows[0].n };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Two uploads of the same new file racing each other: the UNIQUE index wins
    if (err?.code === "23505") throw new OrderError("This receipt has already been uploaded", 409);
    throw err;
  } finally {
    client.release();
  }
}
