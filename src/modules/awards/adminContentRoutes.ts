import express, { RequestHandler, Response, Router } from "express";
import { z } from "zod";
import { AuthedRequest, requireAdmin } from "../../middleware/auth";
import { logAction } from "../../services/auditService";
import { asyncHandler } from "./http";
import {
  createCategory,
  createNominee,
  deleteCategory,
  deleteNominee,
  getAdminContent,
  MAX_PHOTO_BYTES,
  moveCategory,
  moveNominee,
  removeNomineePhoto,
  setNomineePhoto,
  updateCategory,
  updateNominee,
  updatePoll,
} from "./services/contentService";
import { ordersCsv, votesCsv } from "./services/exportService";
import { OrderError } from "./services/orderService";

/**
 * Awards content management and exports, mounted at /api/awards/admin
 * alongside adminRoutes.ts. It's behind the same staff login, and every
 * change is audit-logged (in contentService).
 */
export const awardsAdminContentRouter = Router();
awardsAdminContentRouter.use(requireAdmin);

/** Sends OrderError with its HTTP status. Anything else becomes a normal 500 (via asyncHandler). */
function handle(fn: (req: AuthedRequest, res: Response) => Promise<unknown>) {
  return asyncHandler(async (req, res) => {
    try {
      await fn(req as AuthedRequest, res);
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.httpStatus).json({ error: err.message });
      throw err;
    }
  });
}
function idParam(req: AuthedRequest): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new OrderError("Not found", 404);
  return id;
}
const firstIssue = (e: z.ZodError) => e.issues[0]?.message || "Invalid request";
const r = awardsAdminContentRouter;

r.get(
  "/content",
  handle(async (_req, res) => {
    res.json(await getAdminContent());
  }),
);

const pollSchema = z.object({
  title: z.string().max(120).optional(),
  description: z.string().max(600).nullable().optional(),
  votingOpensAt: z.string().datetime({ offset: true }).optional(),
  votingClosesAt: z.string().datetime({ offset: true }).optional(),
  status: z.enum(["draft", "open", "closed"]).optional(),
  resultsPublic: z.boolean().optional(),
  pricePerVoteKobo: z.number().int().optional(),
  eventName: z.string().max(120).optional(),
  eventDate: z.string().max(60).optional(),
  eventVenue: z.string().max(160).optional(),
});
r.patch(
  "/poll",
  handle(async (req, res) => {
    const parsed = pollSchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError(firstIssue(parsed.error));
    res.json(await updatePoll(req.admin!.username, parsed.data));
  }),
);

const categorySchema = z.object({
  name: z.string().max(100).optional(),
  description: z.string().max(300).nullable().optional(),
  active: z.boolean().optional(),
});
r.post(
  "/categories",
  handle(async (req, res) => {
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError(firstIssue(parsed.error));
    res.status(201).json({ id: await createCategory(req.admin!.username, parsed.data) });
  }),
);
r.patch(
  "/categories/:id",
  handle(async (req, res) => {
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError(firstIssue(parsed.error));
    await updateCategory(req.admin!.username, idParam(req), parsed.data);
    res.json({ ok: true });
  }),
);
r.delete(
  "/categories/:id",
  handle(async (req, res) => {
    await deleteCategory(req.admin!.username, idParam(req));
    res.json({ ok: true });
  }),
);

const moveSchema = z.object({ direction: z.enum(["up", "down"]) });
r.post(
  "/categories/:id/move",
  handle(async (req, res) => {
    const parsed = moveSchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError("direction must be up or down");
    await moveCategory(idParam(req), parsed.data.direction);
    res.json({ ok: true });
  }),
);

const nomineeSchema = z.object({
  categoryId: z.number().int().positive().optional(),
  fullName: z.string().max(100).optional(),
  businessName: z.string().max(160).nullable().optional(),
  bio: z.string().max(2000).nullable().optional(),
  active: z.boolean().optional(),
});
r.post(
  "/nominees",
  handle(async (req, res) => {
    const parsed = nomineeSchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError(firstIssue(parsed.error));
    res.status(201).json({ id: await createNominee(req.admin!.username, parsed.data as { categoryId: unknown; fullName: unknown }) });
  }),
);
r.patch(
  "/nominees/:id",
  handle(async (req, res) => {
    const parsed = nomineeSchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError(firstIssue(parsed.error));
    await updateNominee(req.admin!.username, idParam(req), parsed.data);
    res.json({ ok: true });
  }),
);
r.delete(
  "/nominees/:id",
  handle(async (req, res) => {
    await deleteNominee(req.admin!.username, idParam(req));
    res.json({ ok: true });
  }),
);
r.post(
  "/nominees/:id/move",
  handle(async (req, res) => {
    const parsed = moveSchema.safeParse(req.body);
    if (!parsed.success) throw new OrderError("direction must be up or down");
    await moveNominee(idParam(req), parsed.data.direction);
    res.json({ ok: true });
  }),
);

// Raw image body, like the public receipt upload. ?applyToSameName=1 gives
// the photo to every entry for the same person.
const photoParser = express.raw({ type: () => true, limit: MAX_PHOTO_BYTES });
const photoBody: RequestHandler = (req, res, next) =>
  photoParser(req, res, (err?: any) => {
    if (!err) return next();
    const tooLarge = err.type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? "That photo is too large. The limit is 3 MB." : "The upload didn't come through. Please try again.",
    });
  });
r.post(
  "/nominees/:id/photo",
  photoBody,
  handle(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.json(await setNomineePhoto(req.admin!.username, idParam(req), body, req.query.applyToSameName === "1"));
  }),
);
r.delete(
  "/nominees/:id/photo",
  handle(async (req, res) => {
    await removeNomineePhoto(req.admin!.username, idParam(req));
    res.json({ ok: true });
  }),
);

// CSV exports. They contain voters' phone numbers, so every download is audit-logged.
function sendCsv(res: Response, name: string, csv: string) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="mopdatec-awards-${name}-${stamp}.csv"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(csv);
}
r.get(
  "/export/votes.csv",
  handle(async (req, res) => {
    const csv = await votesCsv();
    await logAction(req.admin!.username, "awards_export_votes", {});
    sendCsv(res, "votes", csv);
  }),
);
r.get(
  "/export/orders.csv",
  handle(async (req, res) => {
    const csv = await ordersCsv();
    await logAction(req.admin!.username, "awards_export_orders", {});
    sendCsv(res, "payments", csv);
  }),
);
