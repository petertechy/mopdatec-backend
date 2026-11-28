import { Router } from "express";
import { awardsAdminContentRouter } from "./adminContentRoutes";
import { awardsAdminRouter } from "./adminRoutes";
import { awardsPublicRouter } from "./routes";
import { startAwardsReconciler } from "./services/orderService";

/**
 * MOPDATEC Awards module: paid public voting. It's isolated from the WiFi
 * and hotspot code. It only touches awards_* tables (database/awards.sql)
 * and AWARDS_* env vars (config.ts), and index.ts mounts it at /api/awards.
 */
export const awardsRouter = Router();
// Admin first, so /admin/* never falls through to a public route
awardsRouter.use("/admin", awardsAdminRouter);
awardsRouter.use("/admin", awardsAdminContentRouter);
awardsRouter.use(awardsPublicRouter);

export function startAwardsJobs(): void {
  startAwardsReconciler();
}
