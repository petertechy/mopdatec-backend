import express, { Request, Router } from "express";
import { attachReceipt, bankTransferEnabled, createBankTransferOrder } from "./services/bankTransferService";
import { MAX_RECEIPT_BYTES } from "./services/rules";
import { getPhoto } from "./services/contentService";
import { z } from "zod";
import { env } from "../../config/env";
import { awardsConfig, isTestMode } from "./config";
import { asyncHandler, clientIp, rateLimit } from "./http";
import { getGateway, GatewayNotConfiguredError } from "./payments";
import { getPollOverview } from "./services/pollService";
import {
  confirmGatewayOrder,
  createGatewayOrder,
  getPublicOrderStatus,
  logPaymentEvent,
  OrderError,
} from "./services/orderService";
import { normalizeNigerianPhone } from "./services/rules";

export const awardsPublicRouter = Router();

const REFERENCE_RE = /^MA26-[0-9A-Z]{10}$/;

// Public site settings the frontend needs before rendering checkout.
awardsPublicRouter.get(
  "/config",
  asyncHandler(async (_req, res) => {
    const bt = awardsConfig.bankTransfer;
    res.json({
      testMode: isTestMode(),
      cardPaymentsEnabled: awardsConfig.gateway === "paystack" ? !!awardsConfig.paystack.secretKey : false,
      maxVotesPerOrder: awardsConfig.maxVotesPerOrder,
      bankTransfer: bankTransferEnabled() ? { bankName: bt.bankName, accountNumber: bt.accountNumber, accountName: bt.accountName } : null,
      contact: {
        phone: awardsConfig.contact.phone || null,
        whatsapp: awardsConfig.contact.whatsapp.replace(/\D/g, "") || null,
        email: awardsConfig.contact.email || null,
        address: awardsConfig.contact.address || null,
      },
    });
  }),
);

// The whole public site's data in one call: poll, categories, nominees and
// live vote shares as percentages, never raw counts (2s cache, see pollService).
awardsPublicRouter.get(
  "/poll",
  rateLimit({ name: "poll", windowMs: 60_000, max: 120 }),
  asyncHandler(async (_req, res) => {
    const overview = await getPollOverview();
    if (!overview) return res.status(404).json({ error: "There's no awards poll running right now" });
    res.json(overview);
  }),
);

awardsPublicRouter.get(
  "/nominees/:slug",
  rateLimit({ name: "nominee", windowMs: 60_000, max: 120 }),
  asyncHandler(async (req, res) => {
    const overview = await getPollOverview();
    if (!overview) return res.status(404).json({ error: "Nominee not found" });
    for (const category of overview.categories) {
      const nominee = category.nominees.find((n) => n.slug === req.params.slug);
      if (nominee) {
        const rank =
          nominee.percent === null
            ? null
            : 1 + category.nominees.filter((n) => (n.percent || 0) > (nominee.percent || 0)).length;
        return res.json({
          poll: overview.poll,
          category: { id: category.id, slug: category.slug, name: category.name, description: category.description },
          nominee,
          rank,
          nomineesInCategory: category.nominees.length,
        });
      }
    }
    res.status(404).json({ error: "Nominee not found" });
  }),
);

const createOrderSchema = z.object({
  method: z.enum(["card", "bank_transfer"]).default("card"),
  nomineeId: z.number().int().positive(),
  votes: z.number(),
  name: z.string().trim().min(2, "Please enter your name").max(80, "Name is too long"),
  phone: z.string().trim().min(7, "Please enter your phone number").max(20),
  email: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || z.string().email().safeParse(v).success, "Please enter a valid email, or leave it empty"),
});

/**
 * Where the gateway sends the voter back to after paying. Uses
 * AWARDS_PUBLIC_SITE_URL when it's set. Otherwise it uses the request's
 * Origin, but only if that origin is in CORS_ORIGIN, so a forged Origin
 * header can't turn our checkout into a redirect to someone else's site.
 */
function siteBaseUrl(req: Request): string {
  if (awardsConfig.publicSiteUrl) return awardsConfig.publicSiteUrl;
  const origin = req.headers.origin;
  if (origin && env.corsOrigins.includes(origin)) return origin.replace(/\/+$/, "");
  throw new OrderError("Payments aren't set up for this site address", 400);
}

awardsPublicRouter.post(
  "/orders",
  rateLimit({ name: "create-order", windowMs: 10 * 60_000, max: 20 }),
  asyncHandler(async (req, res) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid request" });
    }
    const phone = normalizeNigerianPhone(parsed.data.phone);
    if (!phone) return res.status(400).json({ error: "Please enter a valid Nigerian phone number" });

    try {
      if (parsed.data.method === "bank_transfer") {
        const order = await createBankTransferOrder({
          nomineeId: parsed.data.nomineeId,
          votes: parsed.data.votes,
          voterName: parsed.data.name,
          voterPhone: phone,
          voterEmail: parsed.data.email,
          ip: clientIp(req),
          userAgent: req.headers["user-agent"] || null,
        });
        return res.status(201).json({ method: "bank_transfer", ...order });
      }
      const order = await createGatewayOrder({
        nomineeId: parsed.data.nomineeId,
        votes: parsed.data.votes,
        voterName: parsed.data.name,
        voterPhone: phone,
        voterEmail: parsed.data.email,
        ip: clientIp(req),
        userAgent: req.headers["user-agent"] || null,
        siteBaseUrl: siteBaseUrl(req),
      });
      res.status(201).json({ method: "card", ...order });
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.httpStatus).json({ error: err.message });
      if (err instanceof GatewayNotConfiguredError) {
        console.error("[awards]", err.message);
        return res.status(503).json({ error: "Card payments aren't available right now. Please use bank transfer." });
      }
      throw err;
    }
  }),
);

// Public nominee photos uploaded from the dashboard. Each upload gets a new
// id, so a URL never changes content, and it can be cached forever.
awardsPublicRouter.get(
  "/photos/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const photo = Number.isInteger(id) && id > 0 ? await getPhoto(id) : null;
    if (!photo) return res.status(404).json({ error: "Photo not found" });
    res.setHeader("Content-Type", photo.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    // Lets the awards site, which is a different origin from this API, show these in <img>
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(photo.content);
  }),
);

// Polled by the "confirming your payment" screen. If the order is still
// pending, this also asks the gateway (throttled per reference), so votes
// get credited even if the webhook is slow or lost.
awardsPublicRouter.get(
  "/orders/:reference",
  rateLimit({ name: "order-status", windowMs: 60_000, max: 60 }),
  asyncHandler(async (req, res) => {
    const reference = req.params.reference.toUpperCase();
    if (!REFERENCE_RE.test(reference)) return res.status(404).json({ error: "Order not found" });

    try {
      await confirmGatewayOrder(reference);
    } catch (err) {
      if (!(err instanceof GatewayNotConfiguredError)) throw err;
    }
    const status = await getPublicOrderStatus(reference);
    if (!status) return res.status(404).json({ error: "Order not found" });
    res.json(status);
  }),
);

/**
 * Bank-transfer receipt upload. The body is the raw file (image or PDF),
 * not multipart, so no upload library is needed: the browser sends
 * fetch(url, { body: file }). The payer's account name comes in the
 * X-Payer-Name header (URI-encoded). express.raw is scoped to this one
 * route, and the global express.json ignores non-JSON bodies, so nothing
 * else is affected.
 */
// Turns body-parser errors (e.g. over 5 MB) into a clear message instead of the global 500
const rawParser = express.raw({ type: () => true, limit: MAX_RECEIPT_BYTES });
const receiptBody: express.RequestHandler = (req, res, next) =>
  rawParser(req, res, (err?: any) => {
    if (!err) return next();
    const tooLarge = err.type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "That file is too large. The limit is 5 MB." : "The upload didn't come through. Please try again." });
  });

awardsPublicRouter.post(
  "/orders/:reference/receipt",
  rateLimit({ name: "receipt-upload", windowMs: 10 * 60_000, max: 15 }),
  receiptBody,
  asyncHandler(async (req, res) => {
    const reference = req.params.reference.toUpperCase();
    if (!REFERENCE_RE.test(reference)) return res.status(404).json({ error: "Order not found" });

    let payerName: string | null = null;
    const raw = req.headers["x-payer-name"];
    if (typeof raw === "string" && raw) {
      try {
        payerName = decodeURIComponent(raw).trim().slice(0, 100) || null;
      } catch {
        payerName = null;
      }
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      const result = await attachReceipt(reference, body, payerName, clientIp(req));
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.httpStatus).json({ error: err.message });
      throw err;
    }
  }),
);

/**
 * Gateway webhooks, e.g. POST /api/awards/webhooks/paystack. Register this
 * URL in the awards Paystack account's dashboard (Settings > API Keys &
 * Webhooks).
 *
 * The signature is checked over the raw body (index.ts's express.json
 * verify hook keeps it in req.rawBody). The body itself is then used only
 * for its reference: whether to count votes is always decided by a fresh
 * verify call (confirmGatewayOrder), never by what the webhook claims.
 */
awardsPublicRouter.post(
  "/webhooks/:gateway",
  rateLimit({ name: "webhook", windowMs: 60_000, max: 300 }),
  asyncHandler(async (req, res) => {
    let gateway;
    try {
      gateway = getGateway(req.params.gateway.toLowerCase());
    } catch {
      return res.status(404).json({ error: "Unknown gateway" });
    }
    const rawBody: Buffer | undefined = (req as any).rawBody;
    const parsed = gateway.parseWebhook(rawBody, req.headers);

    await logPaymentEvent({
      gateway: gateway.name,
      kind: "webhook",
      eventType: parsed.eventType,
      reference: parsed.reference,
      signatureValid: parsed.signatureValid,
      // Unsigned bodies are logged too, for spotting attacks, but they're never acted on
      payload: req.body ?? null,
    });

    if (!parsed.signatureValid) return res.status(401).json({ error: "Invalid signature" });

    // Acknowledge first: gateways retry if they don't get a fast 2xx
    res.sendStatus(200);

    if (parsed.reference && REFERENCE_RE.test(parsed.reference)) {
      try {
        await confirmGatewayOrder(parsed.reference, { force: true });
      } catch (err: any) {
        // The reconciler and the voter's status polling will retry
        console.error(`[awards] webhook confirm failed for ${parsed.reference}:`, err?.message || err);
      }
    }
  }),
);
