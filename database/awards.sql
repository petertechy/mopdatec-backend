-- MOPDATEC AWARDS: paid public voting (src/modules/awards).
--
-- Kept in its own file, separate from schema.sql, so that the awards module
-- stays isolated from the WiFi/hotspot tables. Nothing here references a WiFi
-- table, and nothing in schema.sql references this one. db/migrate.ts applies
-- schema.sql first and then this file, on every deploy, so everything below
-- must be idempotent, like schema.sql (IF NOT EXISTS / ON CONFLICT / guarded
-- DO blocks).
--
-- Money is kept in kobo (BIGINT), the same unit as plans.price_kobo.
--
-- How a vote gets counted: a vote counts only once it has a row in
-- awards_votes. Two code paths insert that row, and both run inside the same
-- transaction that moves the order to 'paid':
--   - awards/services/orderService.creditOrder() after the gateway's verify
--     API confirms the payment (the webhook and status polling both call it)
--   - the admin approving a bank transfer
-- awards_votes.order_id is UNIQUE, so the same order can never be counted
-- twice, however many webhooks or retries arrive.

-- One voting event ("poll"). The awards use a single poll today, but admins
-- can create or close more without schema changes.
CREATE TABLE IF NOT EXISTS awards_polls (
  id                  SERIAL PRIMARY KEY,
  slug                TEXT UNIQUE NOT NULL,
  title               TEXT NOT NULL,
  description         TEXT,
  voting_opens_at     TIMESTAMPTZ NOT NULL,
  voting_closes_at    TIMESTAMPTZ NOT NULL,
  price_per_vote_kobo BIGINT NOT NULL CHECK (price_per_vote_kobo > 0),
  -- 'draft' = hidden from the public; 'open' = public, and voting is allowed
  -- while now() is between the two timestamps above; 'closed' = public, but
  -- voting has ended early or for good, whatever the timestamps say.
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  results_public      BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (voting_closes_at > voting_opens_at)
);

CREATE TABLE IF NOT EXISTS awards_categories (
  id          SERIAL PRIMARY KEY,
  poll_id     INT NOT NULL REFERENCES awards_polls(id),
  slug        TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  sort_order  INT NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (poll_id, slug)
);

CREATE TABLE IF NOT EXISTS awards_nominees (
  id            SERIAL PRIMARY KEY,
  category_id   INT NOT NULL REFERENCES awards_categories(id),
  -- Globally unique, not just unique per category: it's the shareable
  -- /n/<slug> link nominees post on WhatsApp.
  slug          TEXT UNIQUE NOT NULL,
  full_name     TEXT NOT NULL,
  business_name TEXT,
  bio           TEXT,
  photo_url     TEXT,             -- NULL = the frontend shows an initials avatar
  sort_order    INT NOT NULL DEFAULT 0,
  active        BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_awards_nominees_category ON awards_nominees(category_id);

-- One row per checkout attempt, whether it's paid by card through a gateway
-- or by manual bank transfer. vote_count and amount_kobo are always computed
-- on the server from the poll's price (see orderService.createOrder); the
-- browser never supplies an amount.
--
-- status:
--   pending          created, waiting for payment (or, for bank transfer, a receipt)
--   awaiting_review  bank-transfer receipt uploaded, waiting for an admin
--   paid             payment verified; its awards_votes row exists
--   failed           the gateway says the payment failed or was abandoned
--   rejected         an admin rejected the bank transfer
--   needs_review     money may have been taken but something didn't add up
--                    (amount/currency mismatch, paid after voting closed);
--                    NOT counted, and an admin must decide (see failure_reason)
CREATE TABLE IF NOT EXISTS awards_orders (
  id                     BIGSERIAL PRIMARY KEY,
  reference              TEXT UNIQUE NOT NULL,
  poll_id                INT NOT NULL REFERENCES awards_polls(id),
  category_id            INT NOT NULL REFERENCES awards_categories(id),
  nominee_id             INT NOT NULL REFERENCES awards_nominees(id),
  vote_count             INT NOT NULL CHECK (vote_count > 0),
  unit_price_kobo        BIGINT NOT NULL CHECK (unit_price_kobo > 0),
  amount_kobo            BIGINT NOT NULL CHECK (amount_kobo > 0),
  method                 TEXT NOT NULL CHECK (method IN ('gateway', 'bank_transfer')),
  gateway                TEXT,            -- e.g. 'paystack'; NULL for bank transfer
  status                 TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'awaiting_review', 'paid', 'failed', 'rejected', 'needs_review')),
  failure_reason         TEXT,
  voter_name             TEXT NOT NULL,
  voter_phone            TEXT NOT NULL,
  voter_email            TEXT,            -- optional
  authorization_url      TEXT,            -- the gateway's hosted checkout page
  gateway_transaction_id TEXT,
  gateway_amount_kobo    BIGINT,          -- what the gateway says was actually paid
  gateway_currency       TEXT,
  paid_at                TIMESTAMPTZ,     -- when the gateway says payment happened (or when an admin approved a transfer)
  -- Bank transfer only:
  payer_name             TEXT,            -- name on the account the voter sent money FROM (helps match the bank alert)
  bank_reference         TEXT,            -- the bank alert's transaction/session ID, entered by the approving admin
  reviewed_by            TEXT,            -- admin username (bank transfer, needs_review)
  reviewed_at            TIMESTAMPTZ,
  review_note            TEXT,
  ip_address             TEXT,
  user_agent             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Belt and braces: the server computes amount = votes x price, and the
  -- database refuses any row where that isn't true.
  CHECK (amount_kobo = vote_count * unit_price_kobo)
);

CREATE INDEX IF NOT EXISTS idx_awards_orders_status ON awards_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_awards_orders_nominee ON awards_orders(nominee_id);
CREATE INDEX IF NOT EXISTS idx_awards_orders_phone ON awards_orders(voter_phone);
-- One bank transfer can approve only ONE order. This stops the same bank
-- alert from being used to approve two orders, by mistake or by a voter
-- sending the same receipt twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_awards_orders_bank_reference
  ON awards_orders (lower(bank_reference)) WHERE bank_reference IS NOT NULL;

-- Added after first deploy (ALTER ... IF NOT EXISTS, so it works on both new and existing databases).
--
-- is_test: card orders created while the gateway was on TEST keys (no real
-- money). Set once, at creation, and never changed. Bank transfers are always
-- false, because they're real money even during testing.
-- voided_at/by: set by "Clear test card votes" (adminOrderService.clearTestVotes).
-- The order is kept for the record, but its votes are removed and it can never
-- be credited again. Only is_test orders can ever be voided.
ALTER TABLE awards_orders ADD COLUMN IF NOT EXISTS is_test   BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE awards_orders ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
ALTER TABLE awards_orders ADD COLUMN IF NOT EXISTS voided_by TEXT;

-- The awards night, shown on the public site and policies, editable in Voting settings.
ALTER TABLE awards_polls ADD COLUMN IF NOT EXISTS event_name  TEXT NOT NULL DEFAULT 'MOPDATEC Day Season 19';
ALTER TABLE awards_polls ADD COLUMN IF NOT EXISTS event_date  TEXT NOT NULL DEFAULT '16 December 2026';
ALTER TABLE awards_polls ADD COLUMN IF NOT EXISTS event_venue TEXT NOT NULL DEFAULT 'Abeokuta Sport Club, Oke-Ilewo, Abeokuta';

-- The vote ledger, and the only thing results are computed from. One row per
-- paid order; UNIQUE(order_id) makes counting idempotent.
CREATE TABLE IF NOT EXISTS awards_votes (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT UNIQUE NOT NULL REFERENCES awards_orders(id),
  poll_id     INT NOT NULL REFERENCES awards_polls(id),
  category_id INT NOT NULL REFERENCES awards_categories(id),
  nominee_id  INT NOT NULL REFERENCES awards_nominees(id),
  votes       INT NOT NULL CHECK (votes > 0),
  source      TEXT NOT NULL CHECK (source IN ('gateway', 'bank_transfer_approval')),
  credited_by TEXT,                         -- admin username for approvals; NULL for gateway
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_awards_votes_nominee ON awards_votes(nominee_id);
CREATE INDEX IF NOT EXISTS idx_awards_votes_category ON awards_votes(category_id);

-- Raw record of every webhook call and verify response, for disputes and
-- reconciliation. Never read when deciding whether to count votes; that
-- decision always comes from a fresh call to the gateway's verify API.
CREATE TABLE IF NOT EXISTS awards_payment_events (
  id              BIGSERIAL PRIMARY KEY,
  gateway         TEXT NOT NULL,
  kind            TEXT NOT NULL,            -- 'webhook' | 'verify'
  event_type      TEXT,                     -- e.g. 'charge.success'
  reference       TEXT,
  signature_valid BOOLEAN,
  payload         JSONB,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_awards_payment_events_reference ON awards_payment_events(reference);

-- Bank-transfer receipts, stored in the database itself: they're backed up
-- with everything else, there's no public URL to leak, and no files to
-- manage on the VPS. Photos are shrunk in the voter's browser first (about
-- 200 KB each), and the server refuses anything over 5 MB.
-- sha256 is UNIQUE, so the exact same file can't be attached to two orders.
-- That catches lazy reuse only; the real control is bank_reference above,
-- plus the admin checking the bank alert itself.
CREATE TABLE IF NOT EXISTS awards_receipts (
  id           BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES awards_orders(id),
  sha256       TEXT UNIQUE NOT NULL,
  mime_type    TEXT NOT NULL,           -- detected from the file's bytes, never from the upload's claimed type
  size_bytes   INT NOT NULL,
  content      BYTEA NOT NULL,
  uploaded_ip  TEXT,
  uploaded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_awards_receipts_order ON awards_receipts(order_id);

-- Nominee photos uploaded from the admin dashboard. They're stored in the
-- database like receipts (backed up, nothing to manage on the VPS), but
-- unlike receipts they're PUBLIC: served at /api/awards/photos/<id>. A new
-- upload gets a new id, so they're cached forever. Photos seeded with the
-- starting content are static files on the frontend instead
-- (/awards/nominees/*.jpg). Either kind of path goes in
-- awards_nominees.photo_url.
CREATE TABLE IF NOT EXISTS awards_nominee_photos (
  id          BIGSERIAL PRIMARY KEY,
  sha256      TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  size_bytes  INT NOT NULL,
  content     BYTEA NOT NULL,
  uploaded_by TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Same Supabase lockdown as schema.sql: RLS on and no policies, so the
-- public PostgREST API can't touch these tables. The backend connects as
-- the table owner and isn't affected.
ALTER TABLE awards_polls          ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_categories     ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_nominees       ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_orders         ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_votes          ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_receipts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE awards_nominee_photos ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON awards_polls, awards_categories, awards_nominees, awards_orders, awards_votes, awards_payment_events, awards_receipts, awards_nominee_photos FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON awards_polls, awards_categories, awards_nominees, awards_orders, awards_votes, awards_payment_events, awards_receipts, awards_nominee_photos FROM authenticated';
  END IF;
END $$;

-- Starting content: the real MOPDATEC Awards 2026 categories and nominees
-- supplied by the organisers on 28 Nov 2026. Seeded only when no poll exists
-- yet, so it never duplicates on redeploy and never comes back once admins
-- start editing content from the dashboard. Times are WAT (UTC+1).
--
-- Display convention: full_name holds the name people know the nominee by
-- (usually their market nickname), and business_name holds the subtitle
-- shown under it (their full legal name, plus a role or location where one
-- was given). The same person in several categories is a separate nominee
-- row per category, so each category's votes are counted separately.
DO $$
DECLARE
  v_poll_id INT;
  v_cat_id  INT;
  r         RECORD;
  last_cat  INT := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM awards_polls) THEN
    RETURN;
  END IF;

  INSERT INTO awards_polls (slug, title, description, voting_opens_at, voting_closes_at, price_per_vote_kobo, status, results_public)
  VALUES (
    'mopdatec-awards-2026',
    'MOPDATEC Awards 2026',
    'Celebrating the members, leaders and businesses of Abeokuta Computer Village. Winners will be announced at MOPDATEC Day Season 19, 16 December 2026.',
    '2026-11-30 00:00:00+01',
    '2026-12-10 23:59:59+01',
    10000,  -- N100 per vote
    'open',
    true
  )
  RETURNING id INTO v_poll_id;

  FOR r IN
    SELECT * FROM (VALUES
    (1, 'Outstanding Member of the Year', 1, 'Orumowo', 'Adebiyi Azeez', NULL),
    (1, 'Outstanding Member of the Year', 2, 'Halayo', 'Yusuf Rahman Babatunde', NULL),
    (1, 'Outstanding Member of the Year', 3, 'Arab Money', 'Kazeem Afolabi Owodunni', NULL),
    (1, 'Outstanding Member of the Year', 4, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (1, 'Outstanding Member of the Year', 5, 'Seba 05', 'Sebili Olaniyi Sodiq', NULL),
    (1, 'Outstanding Member of the Year', 6, 'Olatech', 'Salami Quadri Olakunle', NULL),
    (1, 'Outstanding Member of the Year', 7, 'Muzzy', 'Musa Gbemisola Moyeolu', NULL),
    (2, 'Best Exco of the Year', 1, 'Daniel', NULL, NULL),
    (2, 'Best Exco of the Year', 2, 'Baba Christian', NULL, NULL),
    (2, 'Best Exco of the Year', 3, 'Paga', NULL, NULL),
    (2, 'Best Exco of the Year', 4, 'Rostech', NULL, NULL),
    (2, 'Best Exco of the Year', 5, 'Quality', NULL, NULL),
    (3, 'Entrepreneur Member of the Year', 1, 'Together', 'Okunade Noah', NULL),
    (3, 'Entrepreneur Member of the Year', 2, 'Arab Money', 'Kazeem Afolabi Owodunni', NULL),
    (3, 'Entrepreneur Member of the Year', 3, 'EazyLife', 'Bankole Rasheed', NULL),
    (3, 'Entrepreneur Member of the Year', 4, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (3, 'Entrepreneur Member of the Year', 5, 'Olori Makdre', 'Makinde Mariam', NULL),
    (3, 'Entrepreneur Member of the Year', 6, 'Seba 05', 'Sebili Olaniyi Sodiq', NULL),
    (3, 'Entrepreneur Member of the Year', 7, 'Drey Papi', 'Damilare Peter Saanu', NULL),
    (4, 'Best Customer Service Award', 1, 'EazyLife', 'Bankole Rasheed', NULL),
    (4, 'Best Customer Service Award', 2, 'Orumowo', 'Adebiyi Azeez', NULL),
    (4, 'Best Customer Service Award', 3, 'Together', 'Okunade Noah', NULL),
    (4, 'Best Customer Service Award', 4, 'Olori Makdre', 'Makinde Mariam', NULL),
    (4, 'Best Customer Service Award', 5, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (5, 'Icon of the Year', 1, 'Asiwaju Fadeyi', 'Asiwaju Lukman Yemi Fadeyi · MOPDATEC Past Chairman', '/awards/nominees/asiwaju-fadeyi.jpg'),
    (5, 'Icon of the Year', 2, 'Comr Shaba', 'Comr. Shaba Taiwo · MOPDATEC Past Chairman', '/awards/nominees/comr-shaba.jpg'),
    (5, 'Icon of the Year', 3, 'Alhaji Gilo', 'Alhaji Ogunsina Ganiu · MOPDATEC Past Chairman', '/awards/nominees/alhaji-gilo.jpg'),
    (5, 'Icon of the Year', 4, 'Comr Pascal', 'Comr. Adebayo Adebowale (Pasca) · MOPDATEC Past Chairman', '/awards/nominees/comr-pascal.jpg'),
    (6, 'Man of the Year', 1, 'EazyLife', 'Bankole Rasheed', NULL),
    (6, 'Man of the Year', 2, 'Larry', 'Fashina Olalekan Adeyemi', NULL),
    (6, 'Man of the Year', 3, 'Orumowo', 'Adebiyi Azeez', NULL),
    (6, 'Man of the Year', 4, 'Arab Money', 'Kazeem Afolabi Owodunni', NULL),
    (6, 'Man of the Year', 5, 'Olatech', 'Salami Quadri Olakunle', NULL),
    (6, 'Man of the Year', 6, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (6, 'Man of the Year', 7, 'Seba 05', 'Sebili Olaniyi Sodiq', NULL),
    (6, 'Man of the Year', 8, 'Muzzy', 'Musa Gbemisola Moyeolu', NULL),
    (6, 'Man of the Year', 9, 'T.Zamani', 'Chief Salam Abiola', NULL),
    (6, 'Man of the Year', 10, 'Together', 'Okunade Noah', NULL),
    (7, 'Master Distributor of the Year', 1, 'EazyLife', 'Bankole Rasheed', NULL),
    (7, 'Master Distributor of the Year', 2, 'Olori Makdre', 'Makinde Mariam', NULL),
    (7, 'Master Distributor of the Year', 3, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (7, 'Master Distributor of the Year', 4, 'Together', 'Okunade Noah', NULL),
    (7, 'Master Distributor of the Year', 5, 'Yomcom', NULL, NULL),
    (7, 'Master Distributor of the Year', 6, 'JYD', 'Ojebiyi Olajide', NULL),
    (7, 'Master Distributor of the Year', 7, 'Orumowo', 'Adebiyi Azeez', NULL),
    (7, 'Master Distributor of the Year', 8, 'AZ Awesu', 'Awesu Olamilekan Adeyemi', NULL),
    (8, 'Most Influential Person of the Year', 1, 'Neutral', 'Rasak Adetayo', NULL),
    (8, 'Most Influential Person of the Year', 2, 'EazyLife', 'Bankole Rasheed', NULL),
    (8, 'Most Influential Person of the Year', 3, 'Muzzy', 'Musa Gbemisola Moyeolu', NULL),
    (8, 'Most Influential Person of the Year', 4, 'So Simple', 'Fatoki Feyisayo', NULL),
    (8, 'Most Influential Person of the Year', 5, 'T.Zamani', 'Chief Salam Abiola', NULL),
    (8, 'Most Influential Person of the Year', 6, 'Together', 'Okunade Noah', NULL),
    (8, 'Most Influential Person of the Year', 7, 'Larry', 'Fashina Olalekan Adeyemi', NULL),
    (8, 'Most Influential Person of the Year', 8, 'Adex Swag', 'Bashiru Adeola Jamiu', NULL),
    (8, 'Most Influential Person of the Year', 9, 'Drey Papi', 'Damilare Peter Saanu', NULL),
    (8, 'Most Influential Person of the Year', 10, 'Seba 05', 'Sebili Olaniyi Sodiq', NULL),
    (9, 'Best Coordinator of the Year', 1, 'Adebimpe', 'Adeyemi Yusuf Adebimpe · Arena', NULL),
    (9, 'Best Coordinator of the Year', 2, 'Jagaban', 'Morufu Idowu Bello · Adex Complex / Community Zone', NULL),
    (9, 'Best Coordinator of the Year', 3, 'Vino', 'Oguntoyinbo Dayo · Fatgbem', NULL),
    (10, 'Best Engineer of the Year', 1, 'Engr Habeeb', 'Daud Olawale Habeeb', NULL),
    (10, 'Best Engineer of the Year', 2, 'Engr Walad', 'Adewale Adebamigbe', NULL),
    (10, 'Best Engineer of the Year', 3, 'Engr Sunday', 'Sola Rafiu Sunday', NULL),
    (11, 'Young Entrepreneur of the Year', 1, 'Hayzed Cashmoney', 'Tajudeen Azeez Oluwasegun', NULL),
    (11, 'Young Entrepreneur of the Year', 2, 'Ajiboy', 'Ajibola Taofeek', NULL),
    (11, 'Young Entrepreneur of the Year', 3, 'Databoi', NULL, NULL),
    (11, 'Young Entrepreneur of the Year', 4, 'Kolex', NULL, NULL),
    (11, 'Young Entrepreneur of the Year', 5, 'Engr Smith', NULL, NULL),
    (11, 'Young Entrepreneur of the Year', 6, 'Olamosco', NULL, NULL),
    (11, 'Young Entrepreneur of the Year', 7, 'Small Dee Enterprises', NULL, NULL),
    (12, 'Best Leader of the Year', 1, 'Comr Titus', NULL, NULL),
    (12, 'Best Leader of the Year', 2, 'Baba Bose', NULL, NULL),
    (12, 'Best Leader of the Year', 3, 'Yah Salam', NULL, NULL),
    (12, 'Best Leader of the Year', 4, 'Mr Kola', NULL, NULL),
    (12, 'Best Leader of the Year', 5, 'S.A', NULL, NULL)
    ) AS t(cat_order, cat_name, nom_order, nom_name, nom_subtitle, photo_url)
    ORDER BY cat_order, nom_order
  LOOP
    IF r.cat_order <> last_cat THEN
      INSERT INTO awards_categories (poll_id, slug, name, sort_order)
      VALUES (v_poll_id, btrim(regexp_replace(lower(r.cat_name), '[^a-z0-9]+', '-', 'g'), '-'), r.cat_name, r.cat_order)
      RETURNING id INTO v_cat_id;
      last_cat := r.cat_order;
    END IF;

    INSERT INTO awards_nominees (category_id, slug, full_name, business_name, photo_url, sort_order)
    VALUES (
      v_cat_id,
      -- e.g. 'adex-swag-man-of-the-year', the shareable /n/<slug> link
      btrim(regexp_replace(lower(r.nom_name || ' ' || r.cat_name), '[^a-z0-9]+', '-', 'g'), '-'),
      r.nom_name,
      r.nom_subtitle,
      r.photo_url,
      r.nom_order
    );
  END LOOP;
END $$;
