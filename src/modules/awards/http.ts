import { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Wraps an async route handler so that a rejected promise goes to Express's
 * error handler (a clean 500) instead of becoming an unhandled rejection.
 * This matters here: index.ts's uncaughtException handler exits the process,
 * so one unwrapped database error in an awards route could otherwise restart
 * the whole backend, WiFi hotspot included. Every awards route uses this.
 */
export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The voter's real IP. In production, Caddy proxies from localhost, so
 * req.socket.remoteAddress is always 127.0.0.1. Caddy appends the real
 * client IP as the LAST X-Forwarded-For entry, and that is the only one we
 * trust (anything earlier in the header was sent by the client and can be
 * forged). The header is only honoured when the connection really comes
 * from loopback, i.e. from Caddy.
 *
 * Scoped to this module on purpose, rather than switching on Express's
 * global "trust proxy", which would change req.ip and req.protocol for the
 * WiFi routes too.
 */
export function clientIp(req: Request): string {
  const remote = req.socket.remoteAddress || "";
  if (LOOPBACK.has(remote)) {
    const xff = req.headers["x-forwarded-for"];
    const value = Array.isArray(xff) ? xff[xff.length - 1] : xff;
    if (value) {
      const parts = value.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return remote || "unknown";
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Small fixed-window, in-memory, per-IP rate limiter. Per process, so it
 * resets on restart, which is the same trade-off as services/loginThrottle.ts.
 * That's fine for one VPS process. It's a brake on scripted abuse (order
 * spam, hammering the verify API), not a security boundary. The real
 * protection is that votes only count after server-side payment verification.
 */
export function rateLimit(opts: { name: string; windowMs: number; max: number }): RequestHandler {
  const buckets = new Map<string, Bucket>();
  return (req, res, next) => {
    const now = Date.now();
    const key = clientIp(req);
    let b = buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + opts.windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
    }
    if (b.count > opts.max) {
      const retryAfter = Math.ceil((b.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      console.warn(`[awards] rate limit "${opts.name}" hit by ${key}`);
      return res.status(429).json({ error: `Too many requests. Please wait ${retryAfter}s and try again.` });
    }
    next();
  };
}
