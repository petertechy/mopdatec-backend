import { pool } from "../../../db/pool";

export interface PublicPoll {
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
}

export interface PublicNominee {
  id: number;
  slug: string;
  fullName: string;
  businessName: string | null;
  bio: string | null;
  photoUrl: string | null;
  categoryId: number;
  /**
   * Share of the category's votes, 0-100 with one decimal place. null when
   * the poll's results are hidden. Raw vote counts are deliberately never
   * sent to the public site; only the admin sees them.
   */
  percent: number | null;
}

export interface PublicCategory {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  nominees: PublicNominee[];
}

export interface PollOverview {
  poll: PublicPoll;
  categories: PublicCategory[];
}

function mapPoll(r: any): PublicPoll {
  return {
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
  };
}

/** The poll the public site shows: the most recent one that isn't a draft. */
export async function getCurrentPoll(): Promise<PublicPoll | null> {
  const { rows } = await pool.query(
    `SELECT * FROM awards_polls WHERE status IN ('open', 'closed')
     ORDER BY voting_opens_at DESC LIMIT 1`,
  );
  return rows.length ? mapPoll(rows[0]) : null;
}

// A very short cache in front of the leaderboard query. During a voting
// push, hundreds of phones may refresh the leaderboard at once. Two seconds
// of staleness is invisible to people, and it caps the database at about
// one leaderboard query every 2 seconds instead of one per visitor.
const OVERVIEW_TTL_MS = 2_000;
let overviewCache: { at: number; value: PollOverview | null } | null = null;

export function invalidateOverviewCache() {
  overviewCache = null;
}

export async function getPollOverview(): Promise<PollOverview | null> {
  if (overviewCache && Date.now() - overviewCache.at < OVERVIEW_TTL_MS) {
    return overviewCache.value;
  }
  const value = await loadPollOverview();
  overviewCache = { at: Date.now(), value };
  return value;
}

async function loadPollOverview(): Promise<PollOverview | null> {
  const poll = await getCurrentPoll();
  if (!poll) return null;

  const [cats, noms] = await Promise.all([
    pool.query(
      `SELECT id, slug, name, description FROM awards_categories
       WHERE poll_id = $1 AND active = true ORDER BY sort_order, id`,
      [poll.id],
    ),
    pool.query(
      `SELECT n.id, n.slug, n.full_name, n.business_name, n.bio, n.photo_url, n.category_id,
              COALESCE(v.total, 0) AS votes
       FROM awards_nominees n
       JOIN awards_categories c ON c.id = n.category_id
       LEFT JOIN (SELECT nominee_id, SUM(votes) AS total FROM awards_votes WHERE poll_id = $1 GROUP BY nominee_id) v
         ON v.nominee_id = n.id
       WHERE c.poll_id = $1 AND c.active = true AND n.active = true
       ORDER BY n.category_id, n.sort_order, n.id`,
      [poll.id],
    ),
  ]);

  // Category totals, used only to turn raw counts into percentages
  const categoryTotals = new Map<number, number>();
  for (const r of noms.rows) {
    categoryTotals.set(r.category_id, (categoryTotals.get(r.category_id) || 0) + Number(r.votes));
  }

  const byCategory = new Map<number, PublicNominee[]>();
  for (const r of noms.rows) {
    const list = byCategory.get(r.category_id) || [];
    const total = categoryTotals.get(r.category_id) || 0;
    list.push({
      id: r.id,
      slug: r.slug,
      fullName: r.full_name,
      businessName: r.business_name,
      bio: r.bio,
      photoUrl: r.photo_url,
      categoryId: r.category_id,
      percent: poll.resultsPublic ? (total > 0 ? Math.round((Number(r.votes) / total) * 1000) / 10 : 0) : null,
    });
    byCategory.set(r.category_id, list);
  }

  const categories: PublicCategory[] = cats.rows.map((c) => {
    const nominees = byCategory.get(c.id) || [];
    return {
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description,
      nominees,
    };
  });

  return { poll, categories };
}

export interface NomineeForOrder {
  nomineeId: number;
  categoryId: number;
  pollId: number;
  fullName: string;
  categoryName: string;
  pricePerVoteKobo: number;
  pollStatus: "draft" | "open" | "closed";
  votingOpensAt: Date;
  votingClosesAt: Date;
}

/**
 * Everything the server needs to price and validate an order. Returns null
 * if the nominee doesn't exist or it, its category or its poll is hidden.
 */
export async function getNomineeForOrder(nomineeId: number): Promise<NomineeForOrder | null> {
  const { rows } = await pool.query(
    `SELECT n.id AS nominee_id, n.full_name, c.id AS category_id, c.name AS category_name,
            p.id AS poll_id, p.price_per_vote_kobo, p.status, p.voting_opens_at, p.voting_closes_at
     FROM awards_nominees n
     JOIN awards_categories c ON c.id = n.category_id
     JOIN awards_polls p ON p.id = c.poll_id
     WHERE n.id = $1 AND n.active = true AND c.active = true AND p.status <> 'draft'`,
    [nomineeId],
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    nomineeId: r.nominee_id,
    categoryId: r.category_id,
    pollId: r.poll_id,
    fullName: r.full_name,
    categoryName: r.category_name,
    pricePerVoteKobo: Number(r.price_per_vote_kobo),
    pollStatus: r.status,
    votingOpensAt: new Date(r.voting_opens_at),
    votingClosesAt: new Date(r.voting_closes_at),
  };
}
