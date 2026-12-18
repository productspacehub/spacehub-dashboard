# Spacehub Occupancy Dashboard

Real-time unit occupancy rate for Spacehub, pulled from the Storeganise Admin API.
Access is gated behind Google login, restricted to `@spacehub.id` accounts.

This repo is the **metrics dashboard** only: Occupancy, Cash-in, Revenue
(Accrual), Move Activity, Cohort retention, Booking Activity, the address
profile/mapping pages, the daily snapshot and revenue-sync crons, and the
`/api/digest` endpoint for the Slack digest. The admin **booking tool** lives
in its own app, [spacehub-booking](https://github.com/productspacehub/spacehub-booking).

## Setup

1. In the Storeganise admin app, go to **Settings > Developer** and create an API key
   (requires the `manager` role).
2. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials),
   create an OAuth client ID (**APIs & Services > Credentials > Create Credentials
   > OAuth client ID**, application type **Web application**). Set the authorized
   redirect URI to `<your-deployed-url>/api/auth/callback/google` (and
   `http://localhost:3000/api/auth/callback/google` for local dev).
3. Copy `.env.example` to `.env.local` and fill in `STOREGANISE_API_KEY`,
   `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, and `AUTH_SECRET` (generate the last
   one with `npx auth secret`).
4. Install dependencies and run the dev server:

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) — you'll be redirected to
`/login` until you sign in with a `@spacehub.id` Google account.

## How it works

- `src/lib/storeganise.ts` calls the Storeganise Admin API (`GET /api/v1/admin/sites`
  and `GET /api/v1/admin/units`, paginated) and computes occupancy per site and
  overall. A unit counts as part of a site's capacity unless its state is
  `archived`; `occupied` units divided by that capacity is the occupancy rate.
- `src/app/api/occupancy/route.ts` exposes that computation as a server-side API
  route, so the Storeganise API key never reaches the browser.
- `src/app/page.tsx` polls `/api/occupancy` every 60 seconds and renders the
  overall rate plus a per-site breakdown, linking to `/occupancy` for detail.
- `getUnitsDetail` in `src/lib/storeganise.ts` additionally fetches
  `GET /api/v1/admin/unit-rentals?state=occupied&include=owner` to resolve a
  customer's email for each occupied unit (joined by `unitId`), and reads
  `blockedReason` directly off blocked units. `src/app/api/occupancy/units/route.ts`
  exposes this as a status breakdown (percentages exclude archived units from
  the total) plus a flat per-unit list; `src/app/occupancy/page.tsx` renders it
  with status tabs (Available/Occupied/Reserved/Blocked — Archived has no tab
  since there's nothing actionable to do with an archived unit, though its
  count still shows in the breakdown summary). The breakdown itself is one
  100%-stacked bar (not four separate meters) so the whole unit pool's
  composition reads at a glance, colored by reusing existing status tokens
  (available=status-good, occupied=series-1, reserved=status-warning,
  blocked=status-critical) with a legend underneath. Below that, a site
  filter and a table
  whose columns adapt to the selected status: customer email + latest invoice
  for Occupied, blocked reason for Blocked, and customer name + phone + email
  for Reserved (so sales can follow up on payment before move-in).
- The Available tab shows Floor, Unit type, Size, and Price/month — so sales
  can quote a potential customer without opening Storeganise separately. Floor
  and the raw size (`length`/`width`/`height`/`measure`) come straight off the
  Unit object; Unit type name and price need a separate
  `GET /v1/admin/unit-types` fetch (`fetchUnitTypes`), joined by `typeId`. Two
  caveats worth knowing: (1) this endpoint's response shape wasn't in the docs
  available while building this — only the field names used elsewhere in the
  API were available as a guide (an `id` + Sites-style `title` map) — so it
  fails soft (`.catch(() => [])`) rather than breaking the whole Available tab
  if the shape turns out to be different in practice; (2) price prefers the
  unit's own `defaultPrice`, falling back to the unit type's price only when
  the unit doesn't have its own — matching Storeganise's own documented
  behavior ("a move-in job that doesn't specify a unit price uses the type's
  price"), but this fallback hasn't been checked against a real unit that
  actually needs it.
- Reserved units resolve owner contact info the same way as Occupied ones —
  `fetchRentalsWithOwner` is called for both `state=occupied` and
  `state=reserved` against `GET /v1/admin/unit-rentals?include=owner`. The
  Reserved tab also shows when the reservation was made, from that same
  rental's `created` field.
- The latest invoice (number, state, paid date) shown on the Occupied tab
  comes from `GET /api/v1/admin/invoices?start=<60 days ago>`, grouped
  client-side by `unitRentalId` and matched back to units via the same
  occupied-rentals fetch used for owner email. Invoices only support
  filtering by a single `unitRentalId` per request, so fetching one per
  occupied unit wouldn't scale — a 60-day window comfortably covers the
  latest invoice for any actively-occupied unit given they're billed
  monthly; a unit with nothing in that window simply shows no invoice.
  The invoice "number" customers see is the `sid` field, not `id`.
- The Blocked tab shows how long a unit has been blocked ("blockedDuration",
  formatted as e.g. "1 Tahun 3 Bulan 5 Hari" — zero-valued units are omitted
  wherever they fall, not just when leading, so 6 months exactly reads as
  "6 Bulan" rather than "6 Bulan 0 Hari", and a same-day block reads as
  "0 Hari"). There's no `blockedAt` field on
  the Unit itself — the timestamp comes from that unit's action history,
  `GET /v1/admin/units/:unitId/actions`, finding the most recent entry with
  `type: "unit.block"` (actions come back newest-first). This is a separate
  API call per currently-blocked unit since that endpoint has no bulk/
  multi-unit form — acceptable since blocked units are a small subset of the
  total. `formatDurationSince` walks forward year-by-year then month-by-month
  with native Date arithmetic rather than subtracting date components
  directly, to avoid a negative-day-count bug that a naive approach hits for
  start dates near month-end (e.g. Jan 31 to Mar 1). Some blocked units may
  have no `unit.block` entry in their history (blocked before this action log
  existed, or via a path that doesn't log it) — those just show no duration.
- **Historical comparison** ("+2 units vs yesterday", the trend chart). Storeganise's
  API only reflects current state — there's no history endpoint — so
  `/api/cron/snapshot` runs once daily (`vercel.json`, 17:00 UTC = 00:00 WIB) and
  writes one row per site to a Postgres `occupancy_snapshots` table (`src/lib/db.ts`,
  `src/lib/snapshots.ts`), guarded by a `CRON_SECRET` check since it's excluded
  from the login-required proxy matcher (Vercel Cron has no session). Both
  `/api/occupancy` and `/api/occupancy/units` then compare today's live
  Storeganise numbers against a stored snapshot — `?compareTo=yesterday|7d|30d|
  YYYY-MM-DD` on the units endpoint — and degrade to `delta: null` /
  `available: false` rather than failing the page if the database or a given
  date's snapshot isn't there yet (most relevantly: right after this feature
  first ships, before the cron has run even once). `getTrend` aggregates the
  last 30 days of occupied-unit counts for the sparkline. Dates are labeled by
  Jakarta calendar day throughout, computed via `toLocaleDateString("en-CA",
  { timeZone: "Asia/Jakarta" })` rather than UTC, and read back from Postgres
  with an explicit `to_char(..., 'YYYY-MM-DD')` cast — a bare `date` column
  otherwise comes back through `pg` as a JS `Date` at UTC midnight, which can
  print as the wrong day once serialized and re-parsed in a non-UTC timezone.
- **Cash-in** (`/cash-in`, plus a summary card on the home page). Unlike occupancy,
  Storeganise retains full payment history, so this needs no snapshot table or
  cron — any month, past or present, can be recomputed on demand the same way.
  `/cash-in` has a period selector (Bulan ini / Bulan lalu / Bulan lain) so a
  closed month's final numbers stay reachable at any time, not just in the
  first few days of the next month before "month to date" resets to almost
  nothing. `GET /api/cashin?period=` accepts `current` (default, month-to-date
  capped at today), `last` (the previous full calendar month), or a literal
  `YYYY-MM` for any other month (a future month clamps to the current one).
  The response's `isCurrentMonth` flag tells the UI which wording to use: for
  the live month, the comparison is "pace" — the same day-of-month cutoff last
  month (e.g. 1–7 September vs 1–7 August, capped to the shorter month where
  relevant so Mar 31 compares against Feb 28/29) — since that's the only fair
  comparison for a partial month; for a closed month, it's simply the full
  month before it, plain "vs Juli" with no "pace" wording. `src/lib/cashin.ts`
  fetches `GET /v1/admin/invoices/payments?start=&end=` for whichever range is
  requested. The main report (`getCashinReport`) additionally fetches each
  unique invoice's line items (`include=entries`, batched at 40 per request
  per Storeganise's own guidance against larger `include` lists) to classify
  every line into New Rent, Extension, Late Fee, Non-rental Item, or Tidak
  Terklasifikasi (uncategorized) — Storeganise has no field for any of these
  distinctions. The main report and the comparison figure run concurrently
  (`Promise.all`, not sequential awaits — an earlier version awaited them one
  after another, which doubled `/api/cashin`'s latency for no reason and was
  the main reason the page needed a manual refresh to load). The comparison
  also uses a separate, cheaper `getCashinTotalExcludingDeposit` rather than
  the full report a second time: it only ever needs a total, never the New
  Rent/Extension split, so it skips the per-rental invoice-history lookup
  below entirely — the most expensive part of categorization, and unnecessary
  for a total.
  - **Security deposits are excluded from cash-in entirely**, tracked
    separately as `depositTotal` — a deposit (one month's rent, collected from
    new tenants) is a refundable liability, not revenue, so it's never rolled
    into `totals`/`total` or any of the five categories. Both the requested
    period and its comparison exclude deposits (via `isDepositEntry`, shared
    by both code paths), so the comparison stays apples-to-apples regardless
    of which period is selected. Detected by matching
    "deposit" in the entry's free-text `desc` — Storeganise documents a
    structured `type: "deposit"` value, but real invoices don't actually use
    it (a real deposit line came through as an ordinary `type: "revenue"`
    entry with `desc: "Deposit"`), so the desc check is the one that matters
    and the type check is just a defensive extra.
  - **New Rent vs Extension**: inferred from invoice history, not any field —
    a unit-rental's first-ever invoice is its New Rent, every later invoice for
    that same rental is an Extension. This means one extra request per unique
    rental referenced in the period (`?unitRentalId=`, no bulk filter exists),
    parallelized the same way blocked-unit durations are elsewhere in this file.
  - **Late Fee / Non-rental Item**: keyword-matched against each entry's
    free-text `desc` (case-insensitive — real samples show "Padlock" and
    "padlock" from different staff), since Storeganise entries only carry a
    generic `type` (`deposit`/`prepayment`/`revenue`) with no category of their
    own. Anything matching no known pattern is "Tidak Terklasifikasi" rather
    than being guessed into the nearest category, so an unrecognized
    description never silently misreports.
  - Every classified line item is returned in `entries` (invoice sid, site,
    category, desc, amount, date) — not just the unclassified ones — so any
    number on `/cash-in` can be traced back to real invoices. The page's "Cari
    transaksi" section filters this list by category and site, so e.g. every
    New Rent transaction at a given site can be found and looked up in
    Storeganise directly, the same way as auditing the uncategorized bucket.
  - A single payment can span multiple categories at once (a real example: one
    payment settling a rent period, a prepay-ahead period, and two late fees
    together) — so the split happens at the line-item level, then each
    payment's amount is allocated across categories in proportion to that
    invoice's own entry composition.
  - Above 400 distinct invoices in the requested period, categorization is
    skipped (the total stays accurate; the breakdown reports everything as
    uncategorized with a `skippedCategorization` flag) rather than risk a slow
    request — this hasn't been exercised against real transaction volume yet.
- `src/lib/moveActivity.ts` / `/api/move-activity` / `/move-activity` power the
  Move Activity module — daily Move In, Move Out, and Extend (renewal) counts
  per site, with the same "Bulan ini / Bulan lalu / Bulan lain" period selector
  as Cash-in (Storeganise keeps full rental/invoice history, so no snapshot DB
  is needed here either).
  - **Move In**: unit rentals whose `startDate` falls in the period, via
    `GET /v1/admin/unit-rentals?start=<from>,<to>` — excluding `submitted`,
    `cancelled`, and `abandoned` states (a rental that never actually
    proceeded to occupancy), everything else counts as a real move-in.
  - **Move Out**: unit rentals with `state=ended` and an `endDate` in the
    period, via `GET /v1/admin/unit-rentals?state=ended&end=<from>,<to>` — read
    directly from Storeganise's own structured field. This replaces an earlier
    manual approach (Move In count minus the day's occupancy change), which is
    fragile to same-day move-out+move-in pairs (net occupancy unchanged, but
    one of each happened) and to occupancy snapshots only being taken once a
    day. **Not yet validated against real production volume** — the
    methodology note on `/move-activity` flags this; compare against manual
    counts for a few weeks before fully trusting it over the old approach.
  - **Extend**: invoices paid in the period that are *not* the rental's
    first-ever invoice — the exact same "first invoice per rental" resolution
    Cash-in uses for its New Rent vs Extension split (`resolveFirstInvoicePerRental`,
    exported from `src/lib/cashin.ts` and reused here), just counted per
    invoice instead of summed as revenue. Since `payment.invoice` already
    carries `unitRentalId`, this needs no separate invoice/entries fetch —
    only `fetchPayments`, also reused from Cash-in. Same 400-unique-invoice
    cap as Cash-in (`MAX_INVOICES_TO_CATEGORIZE`, also exported) — above it,
    Extend is skipped for the period (`skippedExtendCategorization`) rather
    than risk a slow request; Move In/Move Out are unaffected since they don't
    depend on this lookup.
- `src/lib/revenueAccrual.ts` / `/api/revenue-accrual` / `/revenue-accrual`
  (card on `/`) — **Revenue (Accrual)**, by SpaceHub finance's rules:
  - Rent counts in full in the month its period starts; a line covering
    several months (`qty` > 1, e.g. `type: prepayment`) is split evenly by
    `qty`, each part in the month its own period starts. The period is on
    each invoice line (`date` → `endDate`, end exclusive) — the invoice's own
    `startDate`/`endDate` are not the period (verified on real invoices).
  - Late fees and items (same keyword rules as Cash-in, shared from
    `cashin.ts`) count in the month the invoice was created (Jakarta).
  - Only `state: paid` invoices count (Storeganise marks paid only when paid
    in full); a late payment still counts in the period's month, so past
    months can grow. Deposits (`type: deposit` or "deposit" in the
    description) are never revenue. No refunds, no VAT (PTKP).
  - Invoices from the last 24 months are synced into Postgres
    (`revenue_invoices`, `revenue_lines`: amounts and dates only, no customer
    data): daily via Vercel Cron (`/api/cron/revenue-sync`, same
    `CRON_SECRET` as the other crons) and on "Refresh now". Only invoices
    whose state/`updated`/`paid` changed are fetched again; each run stops
    after ~40s and reports `pending`, and the page keeps calling
    `/api/revenue-accrual/sync` until it's 0 (the first fill after deploy).
  - The page reads only the database: month total by category with "vs pace
    bulan lalu" for the current month (last month as it stood on the same
    day, by paid date), not-yet-paid rent for the month, rent already paid for
    later months, a 12-month trend with money received (non-deposit totals of
    invoices paid that month — close to, not identical with, Cash-in), per
    site, and lines that don't fit the rules (rent without a period, `qty` ≠
    months of the period, unclassified) — counted, and listed with invoice
    number, site, description, type, period (last day, as Storeganise shows
    it), qty and the amount landing in the month, to look up in Storeganise.
    Only those lines keep their detail (`revenue_lines.detail`); invoices with
    such lines synced before it existed are fetched once more.
  - **Proyeksi saat tutup buku** (`src/lib/revenueProjection.ts`): the
    month's accrual revenue as it will stand at finance's closing (paid by
    the 5th of the next month), for all sites and only while the month is
    open. From where the month stands today vs where each of the last 12
    closed months stood the same number of days in: realized (paid), unpaid
    issued invoices × the share usually paid before closing, ÷ the share of
    the closing figure usually covered by then. The range is the largest
    miss up/down when the same method is run on each past month with the
    other months' rates (leave-one-out), shown in "Seberapa akurat
    proyeksinya?". Needs 3+ closed months on record; uses each invoice's
    issue date (`created_at`), which rows synced before it existed get on
    their next sync.
- `src/lib/cohort.ts` / `/api/cohort` / `/cohort` (card on `/`) — **Retensi
  Cohort**: monthly retention cohorts for the current month and the 24 before
  it, each followed for up to 24 months.
  - Built from `unit-rentals?state=occupied` and `?state=ended` (start and end
    dates, Jakarta calendar days) — rentals that actually moved in. Where
    status and dates disagree, the status wins: an occupied rental counts as
    renting through today whatever its `endDate` (planned or already past);
    an ended rental whose `endDate` is still ahead counts as gone by today.
    Ended rentals without an `endDate` and rentals without a `startDate` are
    left out.
  - "Rental yang perlu dicek di Storeganise" lists every such rental (site,
    unit, rental id, dates, days past/ahead — no customer names), by issue
    and filtered to the selected site, capped at 500 rows.
  - **Per pelanggan** (default): cohort = month of a customer's first move-in;
    they count as staying at the end of month +k while renting at least one
    unit (moving units isn't leaving; leaving and coming back counts as
    active again). **Per unit**: every rental followed on its own. A rental
    ending on the last day of a month is gone at that month's end; the
    current month is counted as of today. Optional site filter (only that
    site's rentals).
  - Shows headline retention at months 1/3/6/12 and an average curve (both
    weighted by cohort size, over cohorts that reached that month; months
    reached by fewer than 3 cohorts drawn dashed), the heatmap table, and a
    data check: "renting today" from the dates vs what Storeganise currently
    marks occupied (units list / owners of occupied rentals).
  - The daily chart stacks Move In and Extend above a zero baseline (two
    colors, one stack) with Move Out as a separate bar below it — mirroring
    the team's existing weekly "Activation vs Churn" report, just re-colored
    per category and without that report's trendlines.
- `src/lib/bookingActivity.ts` / `/api/booking-activity` / `/booking-activity`
  power the Booking Activity module — daily Booking Baru (count) and Cash-in
  (revenue), broken down by the four internal booking lines (Shared Storage,
  Co-working, Meeting Room, Studio). The revenue figure is labeled "Cash-in"
  in the UI — same label as the Storeganise-based Cash-in module, since
  they're conceptually the same kind of number even though they come from
  different pipelines; internally the code still uses `revenue` /
  `totalRevenue` field names, only the UI-facing label changed. Uses the same
  "Bulan ini / Bulan lalu / Bulan lain" period selector as Cash-in and Move
  Activity. Unlike every other module on
  this dashboard, it reads the shared Postgres `bookings` /
  `booking_addons` tables, which the separate booking app
  ([spacehub-booking](https://github.com/productspacehub/spacehub-booking))
  owns and writes, rather than Storeganise — these four business lines have no
  Storeganise equivalent at all. On the home page it's shown in its own
  "Lini Bisnis Lain" section, visually separated from the three Storeganise-
  backed Self-Storage modules above it, so it reads clearly as a different
  business line rather than one more self-storage metric.
  - **Booking Baru**: every booking whose `start_date` falls on a given day,
    across all four modules, except `status = 'Cancelled'` — a Pending
    Payment booking still counts as a real new booking, the same way Move
    Activity's Move In excludes only rentals that never actually happened.
    Deliberately grouped by `start_date` (when the booking is *for*) rather
    than `created_at` (when the entry was typed into the system, which
    cannot be backdated — see `createBooking` in spacehub-booking's `src/lib/bookings.ts`):
    staff routinely enter a batch of bookings for several different dates in
    one sitting, which would cluster everything on the data-entry day under
    a `created_at` grouping instead of reflecting the days the bookings
    themselves are actually for.
  - **Cash-in** (labeled "Cash-in" in the UI, `revenue`/`totalRevenue`
    internally): booking price plus addon totals, for bookings where
    `status <> 'Cancelled'` and `payment_status = 'Paid'`, grouped by the
    same `start_date` basis as Booking Baru for a consistent time axis.
    **Important caveat**: the `bookings` schema has no payment-date
    timestamp, only a Paid/Unpaid flag — so unlike the Storeganise-based
    Cash-in module (which uses Storeganise's real payment date), this figure
    is attributed to the day the booking *starts*, not the day it was
    actually paid, if those differ. This is called out directly in the
    methodology section on `/booking-activity`.
  - Deliberately kept as a separate module from the Storeganise-based
    Cash-in rather than merged into one combined figure: different data
    source (Postgres vs. Storeganise), different categorization semantics
    (module_type vs. New Rent/Extension/Late Fee/etc.), and keeping them
    apart avoids any regression risk to Cash-in's existing, already-
    validated logic.
- `src/lib/regions.ts` / `src/lib/addressMatch.ts` / `src/lib/addressProfile.ts`
  / `/api/address-profile` / `/address-profile` (linked from `/occupancy`) —
  **Profil Alamat Pelanggan**: what customers actually typed into
  Storeganise's user `address` field (one free-text box — anything from a
  full street address to just "Jakarta"), as groundwork for demographic
  reports. Aggregates only: no address or customer name ever leaves the
  server.
  - Covers every customer in Storeganise, one per person, in exactly one
    segment (`src/lib/customerAddresses.ts`), checked in this order:
    - **active** — owns an occupied rental; address from
      `unit-rentals?state=occupied&include=owner` (the owner object carries
      `address`).
    - **reserved** — has a `reserved` rental, not moved in yet.
    - **moved out** — has an `ended` rental.
    - **registered, never rented** — in the user list (`/v1/admin/users`)
      with none of the above. `@spacehub.id` accounts in this segment are
      left out as staff/test accounts (counted on the page).
    If the user list or the ended/reserved rental lists can't be read, the
    page (and the mapping queue) fall back to active tenants and say why.
  - A segment selector switches every section below it; a table above shows
    people, address fill rate and "down to kota/kab." per segment.
  - **Luar negeri** by country (ISO 3166-1 alpha-2, `src/lib/countries.ts`):
    detected from country names and a few big Asian/Australian cities when
    no Indonesian region is found, skipping street names ("Jl. Singapore").
    European/American city names are deliberately not used — Indonesian
    housing clusters are often named after them. Detected countries still
    sit in the mapping queue to be confirmed. Countries with fewer than 3
    people are folded into a count.
  - Each address is matched against official Kemendagri province /
    regency / district names from the `idn-area-data` package (data © its
    contributors under the Open Database License; read from the package at
    runtime, so `next.config.ts` marks it external and ships its CSVs), plus
    a few unambiguous short forms (Jaksel, Tangsel, DKI, Jogja, Solo…).
    Rules worth knowing:
    - Longest phrase wins ("Jakarta Selatan" over "Jakarta"); words after
      "Jl."/"Kel." are a street/village name, not a city; when several cities
      appear, the last one is used (addresses run small → large) — preferring
      one inside the written province. If skipping street names leaves no
      city at all ("Jl Kemang Raya Jakarta Selatan"), it retries without the
      skip, keeping the result only if it doesn't contradict a written
      province.
    - A bare name shared by a Kota and a Kabupaten ("Bogor") stays ambiguous
      unless a kecamatan settles it; a bare name that's also a province name
      ("Yogyakarta", "Jambi") reads as the province unless "Kota"/"Kab." is
      written.
    - A kecamatan only counts if it's inside the city found, unique within
      the written province, or — with neither — written after "Kec." or
      multi-word. So a lone "Kemang" isn't read as Kec. Kemang in Kabupaten
      Bogor. Words from rejected kecamatan matches go back into the
      unrecognized-words list, since local area names are exactly what that
      list is for.
  - Shows: level reached per address (kecamatan / kota-kab / provinsi /
    luar negeri / tidak dikenali / kosong), very short (1–2 word) inputs,
    postal-code presence, ambiguous and province-conflicting matches,
    province / regency counts, kecamatan with at least 3 people, and words
    appearing in at least 5 unrecognized or province-only addresses —
    candidates for new area aliases, to be confirmed by someone who knows
    the areas rather than guessed.
  - Popular area names that coincide with an official regency elsewhere are
    handled case by case (`AREA_ALIASES` in `regions.ts`): a bare "Kuningan"
    reads as the South Jakarta district, unless "Kota"/"Kab." is written in
    front or Jawa Barat is named. Others like it are still misread until
    added there.
  - The profile applies the manual mappings below on top of automatic
    matching and says how many addresses each accounts for; if they can't be
    loaded it falls back to automatic only and says so.
- `src/lib/addressMapping.ts` / `/api/address-mapping/*` / `/address-mapping`
  (linked from `/address-profile`) — **Pemetaan Alamat**: manual mapping for
  the addresses (of every customer segment above; filterable to active
  tenants) automatic matching couldn't place down to an unambiguous
  city (unrecognized, province-only, foreign, Kota/Kab. ambiguous). In
  production the most common words in unrecognized addresses were building
  words (tower, apartemen, apt, taman), i.e. mostly apartment/building names
  with no city — so this is built around mapping addresses one by one, with
  optional phrase rules for buildings that repeat.
  - **Shows full addresses**, so it's restricted to the exact emails in
    `ADDRESS_MAPPING_ALLOWED_EMAILS` (unset = nobody), on top of normal login;
    the link on `/address-profile` only shows for them.
  - **Overrides** (`address_overrides`) are keyed by a SHA-256 of the
    normalized address text — the dashboard database never stores an
    address. Identical addresses are one queue item, mapped once. A tenant
    editing their address stops matching, so it returns to the queue; stale
    overrides are just counted. Targets: a kecamatan, kota/kabupaten,
    province, "luar negeri" (a country, or unknown), or "tidak bisa dipetakan" (taken out of the
    queue, still counted as unrecognized).
  - **Rules** (`address_rules`) map a phrase (whole words, normalized) to a
    region and apply to every address containing it, new tenants included.
    A rule only ever *adds* detail and never contradicts what the address
    already names — "Contoh Mas, Jakarta Selatan" can go from city to
    kecamatan, but a rule can't move a Bandung address to Jakarta; a
    "luar negeri" rule only applies where nothing Indonesian was found.
    Longest matching phrase wins. Single generic words ("tower", "taman",
    "apartemen"…) are refused as phrases, and an existing rule is never
    silently repointed (409) — delete it first.
  - Precedence: override → rule → automatic match.
  - **Bulk import via an LLM** (`src/lib/addressImport.ts`, run by hand —
    the dashboard never calls an LLM): download the queue as CSV
    (`/api/address-mapping/export`), give it to an LLM chat with the prompt
    shown on the page, then paste or upload its answer.
    - The export has `id` (first 12 hex characters of the address hash),
      `alamat` and `terdeteksi`. House, unit, floor, block and RT/RW numbers
      are removed; 5-digit postal codes and "Sektor 9"-style area numbers
      are kept. No tenant names or contacts.
    - The answer (CSV with comma/semicolon/tab, a ``` block, or a markdown
      table; columns `id,kecamatan,kota_kabupaten,provinsi,negara,status`) is
      matched back by id and turned from region *names* into official codes
      (`/api/address-mapping/import-preview`, saves nothing). Names that
      don't agree with each other, or "tidak yakin", are skipped rather
      than guessed. Suggestions that contradict the city/province written
      in the address are shown but left unticked.
    - Ticked rows are saved by `/api/address-mapping/import` as overrides
      with `source = 'import'` and one `import_batch` id. Only addresses
      still in the queue are taken, and an existing mapping is never
      overwritten. "Batalkan impor ini" deletes a batch; anything re-mapped
      by hand since then stays.
- **Booking tool** — moved to its own app,
  [spacehub-booking](https://github.com/productspacehub/spacehub-booking),
  which has its own README and design notes (`docs/booking-system.md`). It
  keeps the same `/bookings/...` paths on its own domain; when
  `BOOKING_APP_URL` is set, `next.config.ts` redirects old `/bookings/...`
  links on this dashboard there. The two apps share one Postgres database:
  the booking app owns and migrates the booking tables (`customers`,
  `containers`, `rate_packages`, `addons`, `resources`, `bookings`,
  `booking_addons`), and this dashboard only reads `bookings` /
  `booking_addons` (Booking Activity and the Slack digest). Those tables are
  still created by this repo's `0001_baseline.sql` (applied migrations are
  never edited), but every new booking schema change goes in the booking
  app's `migrations/`. `src/lib/bookingConstants.ts` here only keeps the
  module list and labels.
- `src/auth.ts` configures Auth.js (NextAuth v5) with a Google provider; its
  `signIn` callback rejects any email not ending in `@spacehub.id`, with one
  deliberate carve-out: exact emails listed in the `EXTRA_ALLOWED_EMAILS` env
  var (comma-separated) are let in too — for external stakeholders who need
  dashboard access without a spacehub.id account, without opening the domain
  rule up generally. Google OAuth itself doesn't need any reconfiguration for
  this — a Gmail account authenticates with Google just fine; the domain
  check is purely this app's own callback.
- `src/proxy.ts` (Next.js's proxy/middleware convention) requires a valid
  session for every route except `/login` and the auth API routes — an
  unauthenticated request to a page redirects to `/login`, and to an API
  route gets a `401` JSON response instead of the app's data.

- **Daily Slack digest data** (`GET /api/digest`, `src/lib/digest.ts`). This
  app doesn't talk to Slack: [spacehub-slack-notifier](https://github.com/productspacehub/spacehub-slack-notifier)
  calls this endpoint at 07:55 WIB, formats the figures and posts them to the
  management channel. It returns yesterday's figures and the month through
  yesterday, paced against the same days last month, for occupancy, cash-in,
  move activity and booking activity. It uses the same report functions as the
  home page cards, so the digest always matches the dashboard. Each section
  succeeds or fails on its own (`{ ok, data | error }`). The endpoint is
  excluded from the login proxy and guarded by `DIGEST_API_SECRET` instead; it
  refuses every request if that's unset.

## Deploying

Deploy to Vercel and set these environment variables in the project settings
(never commit real values to the repo):

- `STOREGANISE_API_KEY` (and optionally `STOREGANISE_BASE_URL`)
- `AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`
- `DATABASE_URL` — auto-added when you connect a Postgres storage (Neon) to
  the project under Settings > Storage; no manual setup needed
- `CRON_SECRET` — generate with `openssl rand -base64 33`
- `DIGEST_API_SECRET` — shared with spacehub-slack-notifier for `/api/digest`;
  generate with `openssl rand -base64 33`
- `EXTRA_ALLOWED_EMAILS` (optional) — comma-separated exact emails to let in
  besides `@spacehub.id`, e.g. an external stakeholder's personal Gmail
- `BOOKING_APP_URL` (optional) — the booking app's URL, so old `/bookings/...`
  links redirect there

Remember to add the deployed URL's `/api/auth/callback/google` as an
authorized redirect URI in the Google Cloud OAuth client — Google will reject
the login otherwise.

### Preview database

Preview deployments use the `spacehub-booking-staging` Neon database instead
of production. It is connected to this project with the env var prefix
`BOOKING_STAGING`, scoped to **Preview** only, so it adds
`BOOKING_STAGING_DATABASE_URL` without touching `DATABASE_URL`.
`getPool()` in `src/lib/db.ts` prefers it when set. It was set up for the
booking tool when that lived here; it also keeps Preview builds of this
dashboard from reading or migrating production data. The booking app
connects the same staging database the same way.

Historical comparisons only go back as far as the cron has been running —
"vs yesterday" won't show a value until the day after this feature is live,
and "30 hari lalu" needs a month of accumulated snapshots.

### Database migrations

The app never creates or alters tables itself. The schema lives in
`migrations/` as numbered SQL files (`0001_baseline.sql`, `0002_...sql`, …),
and `scripts/migrate.mjs` applies the ones a database hasn't run yet, in
order, each in its own transaction, recording them in a `schema_migrations`
table.

- **On deploy:** `npm run build` runs `node scripts/migrate.mjs && next build`,
  so every Vercel build migrates its own database first — Preview builds the
  staging database (`BOOKING_STAGING_DATABASE_URL`), Production builds the
  production one (`DATABASE_URL`). If a migration fails, it's rolled back and
  the build fails, so the previous deployment stays live and nothing is
  half-applied. A Vercel build with no database URL fails rather than
  deploying unmigrated. When the Neon integration also provides the direct
  (non-pooled) URL — `DATABASE_URL_UNPOOLED` / `BOOKING_STAGING_DATABASE_URL_UNPOOLED`
  — the runner uses it; the build log says which variable it used.
- **By hand:** `npm run migrate` applies pending migrations to whatever
  database `.env.local` / the environment points at; `npm run migrate -- --status`
  lists applied and pending files without changing anything.
- `0001_baseline.sql` is the schema exactly as the app used to create it at
  start-up, written idempotently (`IF NOT EXISTS`), so on a database that
  already had it, it changes nothing and is just recorded as applied.

To change the schema:

1. Add a new file with the next number, e.g. `migrations/0002_add_booking_notes.sql`
   (lowercase letters, digits and underscores only).
2. Test it locally (`npm run migrate` against a local Postgres), then push a
   branch: its Preview deployment applies it to the staging database. Check
   the build log for `[migrate] Applied 0002_...`.
3. Merge to Production only after the preview checks out. Take a Neon backup
   (or branch) of the production database first for anything non-trivial.

Rules:

- **Never edit a migration that has already run anywhere** — the runner
  stores each file's checksum and fails the build if an applied file
  changed. Put the change in a new file instead.
- **Only add, never remove, in the same deploy.** Migrations run while the
  previous code is still serving traffic, so a migration should add tables,
  nullable or defaulted columns, and indexes. Dropping or renaming something
  goes in a later migration, once no deployed code uses it.
- Two builds never migrate at the same time (a Postgres advisory lock).

## Known assumption to verify

The Storeganise docs available while building this didn't show a sample
response body for the list endpoints, so `fetchSites`/`fetchUnits` in
`src/lib/storeganise.ts` accept either a bare JSON array or a wrapped
`{ data: [...] }` / `{ results: [...] }` / `{ items: [...] }` object. Confirmed
against a real response to be a bare array; the wrapped-object fallback in
`extractList` can be removed once that's certain to always hold.

Move Activity's Move Out figure (`state=ended` + `endDate` range on
`/v1/admin/unit-rentals`) is based on reading Storeganise's documented API
schema, not a test against real production data — this environment had no
live Storeganise credentials to verify it against. Cross-check it against
manual counts for a few weeks after this ships before treating it as
authoritative over the team's existing (delta-based) tracking.
