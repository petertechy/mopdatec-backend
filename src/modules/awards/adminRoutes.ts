import { Router } from "express";
import { z } from "zod";
import { AuthedRequest, requireAdmin } from "../../middleware/auth";
import { asyncHandler } from "./http";
import {
  approveBankTransfer,
  clearTestVotes,
  getOrder,
  getReceipt,
  listOrders,
  orderSummary,
  rejectBankTransfer,
} from "./services/adminOrderService";
import { OrderError } from "./services/orderService";

/**
 * Awards admin API, mounted at /api/awards/admin. It uses the same staff
 * login as the WiFi dashboard (requireAdmin), and every approve or reject
 * is written to admin_audit_log.
 */
export const awardsAdminRouter = Router();
awardsAdminRouter.use(requireAdmin);

const STATUSES = ["pending", "awaiting_review", "paid", "failed", "rejected", "needs_review"] as const;

awardsAdminRouter.get(
  "/summary",
  asyncHandler(async (_req, res) => {
    res.json(await orderSummary());
  }),
);

const listSchema = z.object({
  status: z.enum(STATUSES).optional(),
  method: z.enum(["gateway", "bank_transfer"]).optional(),
  search: z.string().max(100).optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});

awardsAdminRouter.get(
  "/orders",
  asyncHandler(async (req, res) => {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: "Invalid filters" });
    res.json(await listOrders(parsed.data));
  }),
);

awardsAdminRouter.get(
  "/orders/:reference",
  asyncHandler(async (req, res) => {
    const order = await getOrder(req.params.reference.toUpperCase());
    if (!order) return res.status(404).json({ error: "Order not found" });
    res.json(order);
  }),
);

// Receipts are served only here, behind the admin login, never from a
// public URL. nosniff plus the type we detected ourselves stops the
// browser from treating an uploaded file as anything other than an image
// or a PDF.
awardsAdminRouter.get(
  "/receipts/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: "Receipt not found" });
    const receipt = await getReceipt(id);
    if (!receipt) return res.status(404).json({ error: "Receipt not found" });
    res.setHeader("Content-Type", receipt.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.send(receipt.content);
  }),
);

// "Clear test card votes". The body must say {"confirm":"CLEAR"}, so a stray
// request can't trigger it. Only test-key card orders are affected (see
// adminOrderService.clearTestVotes), and the action is audit-logged.
awardsAdminRouter.post(
  "/test-votes/clear",
  asyncHandler(async (req: AuthedRequest, res) => {
    if (req.body?.confirm !== "CLEAR") return res.status(400).json({ error: 'Type CLEAR to confirm' });
    res.json(await clearTestVotes(req.admin!.username));
  }),
);

const approveSchema = z.object({
  bankReference: z.string().min(1, "Enter the transaction reference from the bank alert"),
  note: z.string().max(500).optional(),
});

awardsAdminRouter.post(
  "/orders/:reference/approve",
  asyncHandler(async (req: AuthedRequest, res) => {
    const parsed = approveSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid request" });
    try {
      const order = await approveBankTransfer(
        req.params.reference.toUpperCase(),
        req.admin!.username,
        parsed.data.bankReference,
        parsed.data.note?.trim() || null,
      );
      res.json(order);
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.httpStatus).json({ error: err.message });
      throw err;
    }
  }),
);

const rejectSchema = z.object({ reason: z.string().min(1, "Please give a reason").max(500) });

awardsAdminRouter.post(
  "/orders/:reference/reject",
  asyncHandler(async (req: AuthedRequest, res) => {
    const parsed = rejectSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid request" });
    try {
      const order = await rejectBankTransfer(req.params.reference.toUpperCase(), req.admin!.username, parsed.data.reason);
      res.json(order);
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.httpStatus).json({ error: err.message });
      throw err;
    }
  }),
);
