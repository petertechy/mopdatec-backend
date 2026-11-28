import crypto from "crypto";
import { pool } from "../../../db/pool";
import { logAction } from "../../../services/auditService";
import { checkVotingWindow, cleanText, slugify, uniqueSlug } from "./contentRules";
import { OrderError } from "./orderService";
import { invalidateOverviewCache } from "./pollService";
import { detectReceiptType } from "./rules";

export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

export interface AdminNominee {
  id: number;
  categoryId: number;
  slug: string;
  fullName: string;
  businessName: string | null;
  bio: string | null;
  photoUrl: string | null;
  sortOrder: number;
  active: boolean;
  votes: number;
  orders: number;
}

export interface AdminCategory {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  sortOrder: number;
  active: boolean;
  votes: number;
  nominees: AdminNominee[];
}

export interface AdminPoll {
  id: number;
  slug: string;
  title: string;
  description: string | null;
  votingOpensAt: string;
  votingClosesAt: string;
  pricePerVoteKobo: number;
  status: "draft" | "open" | "closed";
  resultsPublic: boolean;
  eventName: string;
  eventDate: string;
  eventVenue: string;
  /** Orders that lock the price: everything except cleared test orders */
  orderCount: number;
}

/** The poll admins are editing: the newest one, whatever its status (drafts included). */
async function currentPollId(): Promise<number> {
  const { rows } = await pool.query(`SELECT id FROM awards_polls ORDER BY id DESC LIMIT 1`);
  if (!rows.length) throw new OrderError("No awards poll exists yet", 404);
  return rows[0].id;
}

/** Everything the content screen needs in one call, including hidden items and vote counts. */
export async function getAdminContent(): Promise<{ poll: AdminPoll; categories: AdminCategory[] }> {
  const pollId = await currentPollId();
  const [p, cats, noms] = await Promise.all([
    pool.query(`SELECT p.*, (SELECT count(*)::int FROM awards_orders o WHERE o.poll_id = p.id AND o.voided_at IS NULL) AS order_count FROM awards_polls p WHERE id = $1`, [pollId]),
    pool.query(`SELECT * FROM awards_categories WHERE poll_id = $1 ORDER BY sort_order, id`, [pollId]),
    pool.query(
      `SELECT n.*,
              COALESCE((SELECT sum(v.votes) FROM awards_votes v WHERE v.nominee_id = n.id), 0)::bigint AS votes,
              (SELECT count(*)::int FROM awards_orders o WHERE o.nominee_id = n.id) AS orders
       FROM awards_nominees n JOIN awards_categories c ON c.id = n.category_id
       WHERE c.poll_id = $1 ORDER BY n.sort_order, n.id`,
      [pollId],
    ),
  ]);
  const r = p.rows[0];
  const poll: AdminPoll = {
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    votingOpensAt: new Date(r.voting_opens_at).toISOString(),
    votingClosesAt: new Date(r.voting_closes_at).toISOString(),
    pricePerVoteKobo: Number(r.price_per_vote_kobo),
    status: r.status,
    resultsPublic: r.results_public,
    eventName: r.event_name,
    eventDate: r.event_date,
    eventVenue: r.event_venue,
    orderCount: r.order_count,
  };
  const byCat = new Map<number, AdminNominee[]>();
  for (const n of noms.rows) {
    const list = byCat.get(n.category_id) || [];
    list.push({
      id: n.id,
      categoryId: n.category_id,
      slug: n.slug,
      fullName: n.full_name,
      businessName: n.business_name,
      bio: n.bio,
      photoUrl: n.photo_url,
      sortOrder: n.sort_order,
      active: n.active,
      votes: Number(n.votes),
      orders: n.orders,
    });
    byCat.set(n.category_id, list);
  }
  const categories = cats.rows.map((c) => {
    const nominees = byCat.get(c.id) || [];
    return {
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description,
      sortOrder: c.sort_order,
      active: c.active,
      votes: nominees.reduce((s, n) => s + n.votes, 0),
      nominees,
    };
  });
  return { poll, categories };
}

function changed(admin: string, action: string, details: Record<string, unknown>) {
  invalidateOverviewCache();
  return logAction(admin, action, details);
}

// ---------------------------------------------------------------- poll

export interface PollUpdate {
  title?: string;
  description?: string | null;
  votingOpensAt?: string;
  votingClosesAt?: string;
  status?: "draft" | "open" | "closed";
  resultsPublic?: boolean;
  pricePerVoteKobo?: number;
  eventName?: string;
  eventDate?: string;
  eventVenue?: string;
}

export async function updatePoll(admin: string, patch: PollUpdate): Promise<AdminPoll> {
  const { poll } = await getAdminContent();

  const opens = patch.votingOpensAt ? new Date(patch.votingOpensAt) : new Date(poll.votingOpensAt);
  const closes = patch.votingClosesAt ? new Date(patch.votingClosesAt) : new Date(poll.votingClosesAt);
  const window = checkVotingWindow(opens, closes);
  if (!window.ok) throw new OrderError(window.error);

  // Changing the price mid-vote would make earlier and later votes cost
  // different amounts. That's only allowed before anyone has ordered.
  if (patch.pricePerVoteKobo !== undefined && patch.pricePerVoteKobo !== poll.pricePerVoteKobo) {
    if (poll.orderCount > 0) throw new OrderError("The price can't change once people have started voting", 409);
    if (!Number.isInteger(patch.pricePerVoteKobo) || patch.pricePerVoteKobo < 100) throw new OrderError("Price must be at least ₦1");
  }
  const title = patch.title !== undefined ? cleanText(patch.title, 120) : poll.title;
  if (!title) throw new OrderError("Title can't be empty");
  const eventName = patch.eventName !== undefined ? cleanText(patch.eventName, 120) : poll.eventName;
  const eventDate = patch.eventDate !== undefined ? cleanText(patch.eventDate, 60) : poll.eventDate;
  const eventVenue = patch.eventVenue !== undefined ? cleanText(patch.eventVenue, 160) : poll.eventVenue;
  if (!eventName || !eventDate || !eventVenue) throw new OrderError("Awards night name, date and venue are all required");

  await pool.query(
    `UPDATE awards_polls SET title = $2, description = $3, voting_opens_at = $4, voting_closes_at = $5,
       status = $6, results_public = $7, price_per_vote_kobo = $8,
       event_name = $9, event_date = $10, event_venue = $11 WHERE id = $1`,
    [
      poll.id,
      title,
      patch.description !== undefined ? cleanText(patch.description, 600) : poll.description,
      opens,
      closes,
      patch.status ?? poll.status,
      patch.resultsPublic ?? poll.resultsPublic,
      patch.pricePerVoteKobo ?? poll.pricePerVoteKobo,
      eventName,
      eventDate,
      eventVenue,
    ],
  );
  await changed(admin, "awards_poll_updated", { before: poll, changes: patch });
  return (await getAdminContent()).poll;
}

// ---------------------------------------------------------------- categories

export async function createCategory(admin: string, input: { name?: unknown; description?: unknown }) {
  const name = cleanText(input.name, 100);
  if (!name) throw new OrderError("Category name is required");
  const pollId = await currentPollId();
  const taken = new Set<string>((await pool.query(`SELECT slug FROM awards_categories WHERE poll_id = $1`, [pollId])).rows.map((r) => r.slug));
  const { rows } = await pool.query(
    `INSERT INTO awards_categories (poll_id, slug, name, description, sort_order)
     VALUES ($1, $2, $3, $4, COALESCE((SELECT max(sort_order) + 1 FROM awards_categories WHERE poll_id = $1), 1))
     RETURNING id`,
    [pollId, uniqueSlug(slugify(name), taken), name, cleanText(input.description, 300)],
  );
  await changed(admin, "awards_category_created", { id: rows[0].id, name });
  return rows[0].id as number;
}

export async function updateCategory(admin: string, id: number, input: { name?: unknown; description?: unknown; active?: unknown }) {
  const { rows } = await pool.query(`SELECT * FROM awards_categories WHERE id = $1`, [id]);
  if (!rows.length) throw new OrderError("Category not found", 404);
  const c = rows[0];
  const name = input.name !== undefined ? cleanText(input.name, 100) : c.name;
  if (!name) throw new OrderError("Category name is required");
  // The slug (and so the shareable link) deliberately stays the same on rename
  await pool.query(`UPDATE awards_categories SET name = $2, description = $3, active = $4 WHERE id = $1`, [
    id,
    name,
    input.description !== undefined ? cleanText(input.description, 300) : c.description,
    typeof input.active === "boolean" ? input.active : c.active,
  ]);
  await changed(admin, "awards_category_updated", { id, before: { name: c.name, active: c.active }, changes: input });
}

/** Only empty-of-orders categories can be deleted. Anything with payment history gets hidden instead, never destroyed. */
export async function deleteCategory(admin: string, id: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT name FROM awards_categories WHERE id = $1 FOR UPDATE`, [id]);
    if (!rows.length) throw new OrderError("Category not found", 404);
    const orders = await client.query(`SELECT count(*)::int AS n FROM awards_orders WHERE category_id = $1`, [id]);
    if (orders.rows[0].n > 0) {
      throw new OrderError("This category has orders, so it can't be deleted. Hide it instead to keep the payment records.", 409);
    }
    await client.query(`DELETE FROM awards_nominees WHERE category_id = $1`, [id]);
    await client.query(`DELETE FROM awards_categories WHERE id = $1`, [id]);
    await client.query("COMMIT");
    await changed(admin, "awards_category_deleted", { id, name: rows[0].name });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Swaps sort_order with the neighbour above or below, for categories or for nominees within one category. */
async function move(table: "awards_categories" | "awards_nominees", id: number, direction: "up" | "down") {
  const scope = table === "awards_categories" ? "poll_id" : "category_id";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT id, sort_order, ${scope} AS scope FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    if (!rows.length) throw new OrderError("Not found", 404);
    const me = rows[0];
    // Normalise to 1..n first, so items that share a sort_order still move predictably
    await client.query(
      `UPDATE ${table} t SET sort_order = x.rn FROM (
         SELECT id, row_number() OVER (ORDER BY sort_order, id) AS rn FROM ${table} WHERE ${scope} = $1
       ) x WHERE t.id = x.id`,
      [me.scope],
    );
    const ordered = (await client.query(`SELECT id FROM ${table} WHERE ${scope} = $1 ORDER BY sort_order, id`, [me.scope])).rows.map((r) => r.id);
    const i = ordered.indexOf(id);
    const j = direction === "up" ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < ordered.length) {
      await client.query(`UPDATE ${table} SET sort_order = $2 WHERE id = $1`, [ordered[i], j + 1]);
      await client.query(`UPDATE ${table} SET sort_order = $2 WHERE id = $1`, [ordered[j], i + 1]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  invalidateOverviewCache();
}

export const moveCategory = (id: number, direction: "up" | "down") => move("awards_categories", id, direction);
export const moveNominee = (id: number, direction: "up" | "down") => move("awards_nominees", id, direction);

// ---------------------------------------------------------------- nominees

export async function createNominee(admin: string, input: { categoryId: unknown; fullName: unknown; businessName?: unknown; bio?: unknown }) {
  const fullName = cleanText(input.fullName, 100);
  if (!fullName) throw new OrderError("Name is required");
  const cat = await pool.query(`SELECT id, slug FROM awards_categories WHERE id = $1`, [input.categoryId]);
  if (!cat.rows.length) throw new OrderError("Category not found", 404);
  const taken = new Set<string>((await pool.query(`SELECT slug FROM awards_nominees`)).rows.map((r) => r.slug));
  const { rows } = await pool.query(
    `INSERT INTO awards_nominees (category_id, slug, full_name, business_name, bio, sort_order)
     VALUES ($1, $2, $3, $4, $5, COALESCE((SELECT max(sort_order) + 1 FROM awards_nominees WHERE category_id = $1), 1))
     RETURNING id`,
    [cat.rows[0].id, uniqueSlug(slugify(fullName, cat.rows[0].slug), taken), fullName, cleanText(input.businessName, 160), cleanText(input.bio, 2000)],
  );
  await changed(admin, "awards_nominee_created", { id: rows[0].id, fullName, categoryId: cat.rows[0].id });
  return rows[0].id as number;
}

export async function updateNominee(
  admin: string,
  id: number,
  input: { fullName?: unknown; businessName?: unknown; bio?: unknown; active?: unknown; categoryId?: unknown },
) {
  const { rows } = await pool.query(
    `SELECT n.*, (SELECT count(*)::int FROM awards_orders o WHERE o.nominee_id = n.id) AS orders FROM awards_nominees n WHERE id = $1`,
    [id],
  );
  if (!rows.length) throw new OrderError("Nominee not found", 404);
  const n = rows[0];
  const fullName = input.fullName !== undefined ? cleanText(input.fullName, 100) : n.full_name;
  if (!fullName) throw new OrderError("Name is required");

  let categoryId = n.category_id;
  if (input.categoryId !== undefined && Number(input.categoryId) !== n.category_id) {
    // Votes belong to a category. Moving a nominee who already has orders would carry their votes into another race.
    if (n.orders > 0) throw new OrderError("This nominee already has orders, so they can't move to another category. Add them to the other category as a new nominee instead.", 409);
    const cat = await pool.query(`SELECT id FROM awards_categories WHERE id = $1`, [input.categoryId]);
    if (!cat.rows.length) throw new OrderError("Category not found", 404);
    categoryId = cat.rows[0].id;
  }

  await pool.query(
    `UPDATE awards_nominees SET full_name = $2, business_name = $3, bio = $4, active = $5, category_id = $6 WHERE id = $1`,
    [
      id,
      fullName,
      input.businessName !== undefined ? cleanText(input.businessName, 160) : n.business_name,
      input.bio !== undefined ? cleanText(input.bio, 2000) : n.bio,
      typeof input.active === "boolean" ? input.active : n.active,
      categoryId,
    ],
  );
  await changed(admin, "awards_nominee_updated", { id, before: { fullName: n.full_name, active: n.active, categoryId: n.category_id }, changes: input });
}

export async function deleteNominee(admin: string, id: number) {
  const { rows } = await pool.query(
    `SELECT full_name, (SELECT count(*)::int FROM awards_orders o WHERE o.nominee_id = n.id) AS orders FROM awards_nominees n WHERE id = $1`,
    [id],
  );
  if (!rows.length) throw new OrderError("Nominee not found", 404);
  if (rows[0].orders > 0) throw new OrderError("This nominee has orders, so they can't be deleted. Hide them instead to keep the payment records.", 409);
  await pool.query(`DELETE FROM awards_nominees WHERE id = $1`, [id]);
  await changed(admin, "awards_nominee_deleted", { id, fullName: rows[0].full_name });
}

/**
 * Stores an uploaded photo and points the nominee at it. With
 * applyToSameName, every nominee with the same name in this poll gets it
 * too, so EazyLife's photo is uploaded once rather than six times.
 */
export async function setNomineePhoto(admin: string, id: number, file: Buffer, applyToSameName: boolean): Promise<{ photoUrl: string; updated: number }> {
  if (!file.length) throw new OrderError("Please choose a photo");
  if (file.length > MAX_PHOTO_BYTES) throw new OrderError("That photo is too large. The limit is 3 MB.", 413);
  const mime = detectReceiptType(file);
  if (!mime || mime === "application/pdf") throw new OrderError("Please upload a JPG, PNG or WebP photo");

  const nominee = await pool.query(
    `SELECT n.id, n.full_name, c.poll_id FROM awards_nominees n JOIN awards_categories c ON c.id = n.category_id WHERE n.id = $1`,
    [id],
  );
  if (!nominee.rows.length) throw new OrderError("Nominee not found", 404);
  const { full_name, poll_id } = nominee.rows[0];

  const sha256 = crypto.createHash("sha256").update(file).digest("hex");
  const ins = await pool.query(
    `INSERT INTO awards_nominee_photos (sha256, mime_type, size_bytes, content, uploaded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [sha256, mime, file.length, file, admin],
  );
  const photoUrl = `/api/awards/photos/${ins.rows[0].id}`;

  const upd = applyToSameName
    ? await pool.query(
        `UPDATE awards_nominees n SET photo_url = $1 FROM awards_categories c
         WHERE c.id = n.category_id AND c.poll_id = $2 AND lower(n.full_name) = lower($3)`,
        [photoUrl, poll_id, full_name],
      )
    : await pool.query(`UPDATE awards_nominees SET photo_url = $1 WHERE id = $2`, [photoUrl, id]);

  await changed(admin, "awards_nominee_photo_set", { id, fullName: full_name, photoUrl, applyToSameName, updated: upd.rowCount });
  return { photoUrl, updated: upd.rowCount ?? 0 };
}

export async function removeNomineePhoto(admin: string, id: number) {
  const { rowCount } = await pool.query(`UPDATE awards_nominees SET photo_url = NULL WHERE id = $1`, [id]);
  if (!rowCount) throw new OrderError("Nominee not found", 404);
  await changed(admin, "awards_nominee_photo_removed", { id });
}

export async function getPhoto(id: number): Promise<{ mimeType: string; content: Buffer } | null> {
  const { rows } = await pool.query(`SELECT mime_type, content FROM awards_nominee_photos WHERE id = $1`, [id]);
  return rows.length ? { mimeType: rows[0].mime_type, content: rows[0].content } : null;
}
