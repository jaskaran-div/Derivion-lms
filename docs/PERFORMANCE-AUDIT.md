# LMS performance, infrastructure and cost audit — November 2026

Scope: the whole repository (Express 5 + Prisma 5.22 API, Next.js 16 / React 19 web app, worker, deploy files) and the
live site, measured on 27 Nov 2026. Changes made in this round are listed in section 6; everything else is a
recommendation with its reasoning.

**How things were measured.** SSH to the EC2 host timed out from the audit machine (port 22 is presumably restricted to
another IP), so server CPU/RAM could not be sampled. The only database reachable was production (the local
`backend/.env` points at it), so nothing was load-tested against it and every database statement run was read-only
(`SELECT 1`, `pg_stat_user_tables`, `pg_indexes`, one `count(*)`). Measurements used instead:

- public production endpoints, timed by phase with curl (DNS / TCP / TLS / first byte);
- AWS's published IP ranges, to locate the EC2 host;
- a benchmark harness that loads the real middleware and controllers against a fake Prisma adding a fixed delay per
  query. It counts sequential database round trips per request, the dominant cost here (section 2). Results are
  reproducible before and after the change.

---

## 1. Architecture as found

| Layer | What runs | Where |
|---|---|---|
| Web | Next.js 16 (`next start`, systemd `derivion-lms-frontend`), all pages client components; nginx `/` → :3000 | EC2 **ap-southeast-2 (Sydney)**, 3.25.147.4 |
| API | Express 5 single process (systemd `derivion-lms-backend`), nginx `/api` → :5000 | same EC2 |
| Worker | `src/workers/index.js` (systemd `derivion-lms-worker`): email + Operations outbox, polls every 5 s | same EC2 |
| Cache / rate limits | Redis (live `/api/health` reports `"cache":"redis"`), memory fallback | same EC2 (assumed local) |
| Database | Supabase Postgres via the transaction pooler (`:6543`, `pgbouncer=true`, `connection_limit=5` in the local URL) | **ap-northeast-2 (Seoul)** |
| Files / video | Private S3 bucket; browser uploads by multipart presigned URLs; playback by 1-hour **S3 presigned URL** directly from S3 | S3 **ap-southeast-2 (Sydney)** |
| CDN | `CLOUDFRONT_DOMAIN` support exists in code but is **not in use** (production thumbnails are `/api/media/...` redirects) | — |
| Errors / logs | Winston JSON to stdout (journald); morgan access log for every request; Sentry only if `SENTRY_DSN` is set | — |

Learners are in India. The app server, its database and its video storage sit in three different places, two of them
far from the users.

**What is already good** (and was left alone):

- Video bytes never pass through EC2. Players stream straight from S3 with HTTP range requests, so concurrent viewers
  do not load the server.
- Auth: 15-minute access JWT, rotating httpOnly refresh cookie with a revocation list, password-change and
  single-device session cut-offs, bcrypt cost 12, per-account and per-IP rate limits (Redis-backed).
- Payments are idempotent: fulfilment and refunds are conditional `updateMany … where status = PENDING/SUCCESS` inside
  transactions, Razorpay signatures are compared in constant time, and the webhook verifies the raw body. A duplicate
  webhook and verify call cannot double-enrol or double-refund.
- The catalog, course structure, categories and settings are already cached (Redis or memory) with prefix
  invalidation on admin writes. The worker claims rows with `FOR UPDATE SKIP LOCKED`.
- Lists that can grow (users, courses, forum, notifications, audit logs) are paginated or capped.
- Video protection: `controlsList="nodownload"`, no context menu, picture-in-picture off for learners, enrolment checked
  on every signed-URL request.

---

## 2. Bottleneck report (ordered by impact)

### B1 — Every database query crosses from Sydney to Seoul *(infrastructure, not changed)*
Each Prisma call is at least one Sydney↔Seoul round trip. The published inter-region latency is about 130–150 ms;
it could not be measured on the server itself. Requests are chains of dependent queries, so API time is roughly
*sequential queries × ~130 ms*, and CPU barely matters. Before this round, at 130 ms per query:

| Request | Sequential queries | ≈ server time |
|---|---|---|
| Save video progress (each viewer, every 30 s) | 6 | 850 ms |
| Open a lesson (signed URL) | 3 (+1 async audit write) | 430 ms |
| Course page, signed in | 2–3 | 290–420 ms |
| Sidebar "new" dots (every 45 s per open tab) | 3 levels, 11 queries | 430 ms |

On top of that, the measured network round trip from India to the Sydney host is ~0.4 s. TLS setup alone is
0.8 s of every first request.

### B2 — The Prisma pool is 5 connections *(configuration, not changed)*
With `connection_limit=5` and ~130 ms per query, one API process can complete at most ~38 queries a second, whatever
the CPU. 1,000 learners watching video send ~33 progress saves a second; at the old 6 queries each that is ~200
queries/s, about five times the pool. Requests would queue and then fail with pool timeouts. This, not EC2 size,
is the first wall the platform hits.

### B3 — API JSON was served uncompressed *(fixed)*
nginx compresses the Next.js HTML but not the API. The 12-course catalog response was 16.4 KB raw, which needs an
extra TCP round trip (~0.4 s from India) beyond the first window.

### B4 — Heartbeat writes *(fixed)*
Every 30-second progress heartbeat also rewrote `enrollments.lastAccessedAt`: one extra write per viewer per 30 s,
serialised after the progress write.

### B5 — Polling from hidden tabs *(fixed)*
Sidebar indicators (11 queries every 45 s), support chat (2 requests every 4 s), the admin support inbox (every 8 s)
and mentor sessions (every 60 s) kept polling in background tabs. A learner with the LMS open in a forgotten tab
costs ~1,900 sidebar requests (~21,000 queries) a day. An admin with the support page open costs ~43,000 chat
requests a day.

### B6 — Smaller findings
- The course page re-rendered ~4 times a second during playback (`timeupdate` → parent state). *Fixed: once a second.*
- Signed URLs were unique per request, so a re-opened lesson or thumbnail never matched the browser cache.
  *Fixed: stable per time window.*
- The catalog list returned full descriptions, requirements and objectives that the cards never show. *Fixed.*
- 13 indexes duplicate a unique constraint or a composite prefix (`users.email`, `users.username`, `courses.slug`,
  `enrollments.userId`, …): extra work on every write. Two foreign keys used by cascades and analytics had no index
  (`content_progress.contentId`, `assessment_attempts.assessmentId`). *Fixed by migration.*
- Bulk student import runs row by row with bcrypt cost 12 and ~4 dependent queries per row: ~0.6–0.9 s per student, so
  a 500-row file takes 5–8 minutes inside one HTTP request. *Not changed; see section 9.*
- Morgan logged every `/api/health` probe. *Fixed (failures still logged).*
- Development logged every Prisma query to the console. *Now opt-in with `PRISMA_LOG_QUERIES=true`.*

### Not bottlenecks
EXPLAIN ANALYZE on production data is not informative yet. The largest table has 96 rows (15 users, 2 enrolments, 8
lessons), so every plan is a sequential scan of a page or two. Index work was therefore driven by schema review and
query shapes (B6). The frontend bundle is reasonable: 126 KB gzip shared runtime (React 19 + Next), 716 KB gzip
across all 68 route chunks, with charts code-split to admin routes. The worker's 5-second poll is a few cheap
indexed queries and is needed for prompt OTP emails.

---

## 3. AWS cost report

Prices are list prices as known at the time of writing; check them in the AWS Pricing Calculator before deciding.

**Video egress is, and will remain, the dominant cost.** Everything else (EC2, S3 storage, requests) is small by
comparison once learners watch video.

| Item | Today | Note |
|---|---|---|
| Video delivery | S3 → internet from Sydney, ≈ $0.114/GB | No CDN, no free tier |
| Same through CloudFront | ≈ $0.109/GB (India edge), **first 1 TB/month free**, S3→CloudFront transfer free | Code support added this round (dormant until configured) |
| Video bitrate | Files are served as uploaded (no transcoding, single rendition) | A 1080p upload at 3–5 Mbps costs 1.3–2.2 GB per viewing hour |
| EC2 | Sydney | The same instance type is ~15% cheaper in Mumbai (e.g. t3.medium ≈ $0.053/h Sydney vs ≈ $0.045/h Mumbai) |

Worked example: 1,000 active learners × 10 viewing hours/month.

| Delivery | GB/month | ≈ USD/month |
|---|---|---|
| Today: original uploads (~1.5 GB/h), S3 direct | 15,000 | ~1,700 |
| CloudFront, same files | 15,000 | ~1,530 (1 TB free) |
| CloudFront + 720p HLS default (~0.7 GB/h), 1080p on demand | ~7,500 | ~700 |

The levers, in order: (1) **serve a sensible default bitrate** (transcode to HLS 360/540/720p). This roughly halves
egress, and AWS Elemental MediaConvert's basic tier is about $0.0075–0.015 per output minute, a one-off cost per
lesson. (2) **CloudFront** for the free terabyte, cheaper India pricing and edge caching. (3) **Co-location** (section
8): this cuts latency rather than dollars, plus ~15% on EC2.

Not recommended now: a larger EC2 instance (CPU is not the constraint, see B1/B2), ElastiCache (the local Redis is
sufficient), or a third-party video platform. Typical per-minute pricing for hosted video platforms is higher than
S3/CloudFront plus one-off transcoding at these volumes.

---

## 4. Database and Prisma report

- **Pooling (action needed):** raise `connection_limit` in the production `DATABASE_URL` from 5 to about 15 and add
  `pool_timeout=20`. The Supabase transaction pooler multiplexes these onto a small number of server connections, so
  this is safe on the current plan. Check the pooler's client limit in the Supabase dashboard if more API processes
  are added.
- **Queries per request (done):** see section 7. Independent reads now run in parallel. Lesson metadata and the
  signed-in user are cached briefly with explicit invalidation.
- **Indexes (done):** migration `20261127000000_index_cleanup` drops 13 redundant indexes and adds 2 foreign-key
  indexes. It changes indexes only, never table data, and uses `IF [NOT] EXISTS` guards. Rollback SQL is in the file.
- **Watch as data grows:** `audit_logs` (624 kB at 26 rows: JSON details). Retention is already enforced at 14 days.
  `notifications` lists by `userId` order by `createdAt`, so add `(userId, createdAt)` if a user's notification count
  reaches the thousands. Catalog search uses `ILIKE '%term%'`, so consider `pg_trgm` once courses number in the
  hundreds.
- **Shared database:** the same Supabase database holds `schema_migrations`/`migrations` tables from other apps
  (Operations). Load or locks from those apps affect the LMS, and a schema mistake in either app can affect the other.
  Separate databases (or at least separate schemas and roles) are advisable before SaaS.

---

## 5. Video streaming report

**Delivery path now:** player → `GET /api/courses/student/content/:id` (enrolment check) → S3 presigned URL (valid
≥ 1 h) → the browser streams the MP4 from S3 Sydney with range requests. On expiry the player silently asks for a
fresh URL. EC2 carries only the small JSON request, so concurrent viewers scale with S3, not the server.

**Changed this round:**
1. Signed URLs are now issued per time window (S3: 30-minute windows, always ≥ 1 h validity). Re-opening a lesson
   returns the identical URL, so the browser's media cache can reuse ranges already downloaded instead of re-fetching
   them. The same applies to `/api/media` thumbnails (3-hour windows).
2. Optional CloudFront signed URLs for private lessons (canned policy, RSA-SHA1, verified by test). They activate only
   when `CLOUDFRONT_DOMAIN`, `CLOUDFRONT_KEY_PAIR_ID` and `CLOUDFRONT_PRIVATE_KEY_PATH` (or `CLOUDFRONT_PRIVATE_KEY`)
   are all set. Until then S3 presigned URLs are used exactly as before.
3. One progress save per 30 s per viewer now costs 3 queries instead of 6 (section 7).
4. Bug fixed: a course **preview video** uploaded in parts (large files) was saved with its raw S3 URL, which a private
   bucket refuses. It is now stored as `/api/media/...` like the single-part upload. Production has no affected rows
   (checked).

**To enable CloudFront (infrastructure steps, ~1 hour):**
1. Create a distribution with the bucket as origin using **Origin Access Control**, and allow the OAC in the bucket
   policy. The bucket stays private.
2. Create a public key and a **key group**. For the `courses/videos/*` and `courses/documents/*` behaviours, set
   "Restrict viewer access" → trusted key group. Leave `courses/*/thumbnails/*`, `courses/*/preview/*` and `avatars/*`
   unrestricted (or signed too: `/api/media` signs them either way).
3. Cache policy: `Managed-CachingOptimized` (query strings excluded from the cache key, so signed URLs share cache
   entries). Use price class "200" (includes India).
4. Put the private key on the server (`chmod 600`), set the three env vars, and restart the backend. No redeploy is
   needed.
5. Billing → Cost Explorer → filter Service = CloudFront and S3, usage type `DataTransfer-Out-Bytes`, to track egress.
   Add a monthly AWS Budget alert on it.

**Download protection, honestly stated.** The app's controls (`nodownload`, no context menu, no PiP, short-lived
enrolment-checked URLs, learner content protection overlay) stop casual saving. A signed URL can still be copied
while it is valid, and any screen recorder can capture playback. Real protection needs encrypted HLS (AES-128 with a
key endpoint that checks enrolment), then DRM (Widevine/FairPlay) if the content justifies it. AES-HLS pairs
naturally with the transcoding step in section 3.

**Concurrent viewers.** S3/CloudFront scale without limit. The API side is the progress heartbeat:
~33 requests/s per 1,000 viewers, now 3 queries each, about 100 queries/s. That needs the pool raised (B2). Beyond
roughly 5,000 concurrent viewers, batch heartbeats (send every 60 s, or buffer in Redis and flush) and/or co-locate
the database (section 8).

---

## 6. Files changed

| File | Change |
|---|---|
| `backend/server.js` | gzip for responses > 1 KB (`compression`); health probes no longer logged; **removed dead Vercel/Render origins from CORS** |
| `backend/src/middleware/auth.js` | signed-in user cached 20 s (Redis or memory); every check still runs per request |
| `backend/src/config/authCacheInvalidation.js` *(new)* | Prisma query extension: any write to a user row clears that user's cache entry (bulk writes clear all), again 1.5 s later to cover open transactions |
| `backend/src/config/database.js` | applies the extension; dev query logging opt-in |
| `backend/src/config/cache.js` | shared key prefix constant |
| `backend/src/controllers/contentController.js` | progress save: cached lesson metadata, parallel reads, `lastAccessedAt` refreshed at most every 5 min and in parallel with the write |
| `backend/src/controllers/courseController.js` | catalog returns card fields only; multipart preview-video URL bug fixed and the key validated to the course's folder |
| `backend/src/config/aws.js` | windowed (stable) signed URLs; optional CloudFront signed URLs |
| `backend/prisma/schema.prisma`, `backend/prisma/migrations/20261127000000_index_cleanup/` | index cleanup (section 4) |
| `backend/package.json`, `package-lock.json` | + `compression@^1.8.2` |
| `backend/.env.example` | pool sizing, CloudFront signing and `PRISMA_LOG_QUERIES` documented |
| `backend/tests/performance.test.js` *(new)*, `backend/tests/auth.test.js` | 12 new tests; the auth fake now routes writes through the real invalidation hook |
| `frontend/src/lib/visibleInterval.ts` *(new)* | `setInterval` that pauses in hidden tabs and catches up when the tab is shown |
| `frontend/.../useNavIndicators.ts`, `UniversalChat.tsx`, `admin/support/page.tsx`, `admin/support/[id]/page.tsx`, `MentorSessions.tsx` | use it |
| `frontend/src/app/courses/[slug]/page.tsx` | course page re-renders once a second during playback, not four times |

Nothing was changed in payments, enrolment rules, access checks or the database data.

---

## 7. Before / after

**Database round trips per request** (benchmark harness, 130 ms simulated per query, steady state):

| Request | Before | After |
|---|---|---|
| Save video progress (heartbeat) | 6 queries, **848 ms** | 3 queries, **288 ms** (−66%) |
| Open lesson (signed URL) | 4 queries, 431 ms | 3 queries, 319 ms |
| Course page, signed in | 4 queries, 287 ms | 3 queries, 147 ms (−49%) |
| Sidebar indicators | 11 queries, 427 ms | 10 queries, 286 ms |
| Any other authenticated call | +1 query for the user | user served from cache after the first call (~20 s) |

**Payload:** catalog page (12 courses, real production data) 16,357 B raw → 10,023 B trimmed → **1,781 B gzipped
(−89% on the wire)**. This now fits in the first TCP window, saving one ~0.4 s round trip for learners in India.
Other JSON responses compress 4–8×.

**Background polling:** hidden tabs now make **0** requests (previously ~1,900 a day per idle learner tab for the
sidebar dots, and ~43,000 a day per idle admin support tab).

**Capacity under the 5-connection pool** (B2): progress saves supported ≈ 38 q/s ÷ queries per save, which rises from
~6/s to ~13/s (≈ 190 → ≈ 380 simultaneous viewers before queueing). With `connection_limit=15` it reaches ≈ 1,100
viewers.

**Verification:** backend tests 62/62 (50 existing + 12 new), `prisma validate`, frontend `tsc` and ESLint (17
warnings, all pre-existing, under the CI limit of 25), `next build` all pass. Not measured: server CPU/RAM and
production latency after deploy (no SSH access during the audit). Re-time the public endpoints after deploying to
confirm.

---

## 8. Security findings

| # | Severity | Finding | Status |
|---|---|---|---|
| S1 | **High** | CORS trusted `derivion-lms.vercel.app` and `derivion-lms-1.onrender.com` with credentials; both are dead (Vercel `DEPLOYMENT_NOT_FOUND`, Render 404). Whoever claims either name could host a page that calls `/api/auth/refresh` with a visitor's `SameSite=None` refresh cookie and read the new access token, which is an account takeover. | **Fixed** (origins now only from `CLIENT_URL`) |
| S2 | Medium | Local development `.env` points at the production database; a stray `prisma migrate dev`/`db push`/seed from a laptop changes production. | Use a local or branch database for development |
| S3 | Medium | The LMS shares a database with other apps (section 4). | Separate before SaaS |
| S4 | Low | Refresh cookie is `SameSite=None`. With the web app and API on one domain, `Lax` would add CSRF defence in depth. | Change once `CLIENT_URL` holds no cross-site origins |
| S5 | Low | Image uploads accept `image/svg+xml`. SVG can carry script; it is served from S3 through a redirect, so it does not run on the LMS origin, but it should still be dropped or sanitised. | Recommend |
| S6 | Low | Uploads are validated by the client-declared MIME type only (no magic-byte check); multer keeps up to 2 GB in memory for the legacy single-request video path (the app normally uses direct multipart to S3). | Recommend lowering the proxy path limit to ~200 MB |
| S7 | Info | `render.yaml` and `allowedDevOrigins` (`*.onrender.com`) are stale. The second only affects `next dev`. | Remove when convenient |
| S8 | Info | Backups: `npm run db:backup` exists. Supabase daily backups depend on the plan; confirm point-in-time recovery is on before SaaS. | Verify |

No secrets are logged; `sendDefaultPii` is off in Sentry; client error reports are truncated; webhook and integration
signatures use constant-time comparison.

---

## 9. Deployment instructions

On the server (`~/apps/Derivion-lms`, see `docs/DEPLOYMENT-GUIDE.md`):

```bash
git pull --ff-only origin main
cd backend && npm ci                      # new dependency: compression
npx prisma migrate status                 # shows 20261127000000_index_cleanup as pending
npx prisma migrate deploy                 # index changes only; seconds on current data
cd ../frontend && npm ci && npm run build
sudo systemctl restart derivion-lms-backend derivion-lms-frontend derivion-lms-worker
```

Before restarting, check the production `backend/.env`:

1. `DATABASE_URL`: set `connection_limit=15&pool_timeout=20` (keep `pgbouncer=true`). This is the single most
   important capacity setting (B2).
2. `CLIENT_URL` must include `https://lms.derivion.in` (it must already, or browser POSTs would be failing).
3. CloudFront stays off unless all of `CLOUDFRONT_DOMAIN`, `CLOUDFRONT_KEY_PAIR_ID` and a key are set. Leave them
   unset until the distribution from section 5 exists.

After deploying: `curl -sI -H 'Accept-Encoding: gzip' 'https://lms.derivion.in/api/courses?limit=12' | grep -i content-encoding`
should print `gzip`. Play a lesson, reload it, confirm progress saves (Network tab: `progress` → 200). Sign in as a learner
on two browsers: the first must be signed out on its next request.

**Rollback:** `git revert` the commit, restart. The migration only touches indexes and need not be reverted; if
desired, recreate dropped indexes with the SQL in the migration's header.

---

## 10. Remaining scalability limits and next steps

In priority order:

1. **Co-locate in ap-south-1 (Mumbai).** Move EC2 and the S3 bucket to Mumbai and create the Supabase project in
   Mumbai (Supabase offers ap-south-1). Expected effect: per-query latency falls from ~130 ms to ~1–2 ms, so typical API
   time falls from 300–900 ms to under 50 ms, plus ~0.3 s less network time per request for Indian learners. This is
   the largest available improvement, larger than all code changes combined. Plan a maintenance window: `pg_dump` /
   restore, `aws s3 sync`, DNS cut-over.
2. **Raise the Prisma pool** (B2). It is an env change.
3. **Transcode to HLS** (360/540/720p, optionally AES-128) with MediaConvert on upload; serve via CloudFront. This
   halves egress and adds real download protection.
4. **Bulk import:** move to the worker (queue rows, process in the background, report progress), and batch
   `createMany` inside a transaction. Temporary passwords that must be changed at first login can use bcrypt cost 10.
5. **Progress heartbeat at scale:** above ~5k concurrent viewers, buffer heartbeats in Redis and flush every minute.
6. **Multiple API processes:** the code is ready (shared Redis rate limits and cache, auth cache invalidated across
   processes through Redis). Run 2 processes behind nginx, or PM2 cluster, when one CPU saturates.

### Multi-tenancy (SaaS) readiness — report only, nothing changed

Today there is **one tenant**. `School` is a sub-unit of that tenant (classes, batches, teachers), not an isolation
boundary. Courses, categories, settings (`site_settings`), payments (one Razorpay account from env), email sender,
branding and admin rights are all global. Every `ADMIN` sees everything.

Required changes, in order:

1. **`Organization` model** (id, slug, domain(s), branding, plan, feature flags, Razorpay/SMTP credentials encrypted per
   org) and **`organizationId` on every tenant-owned table**: users, courses, categories, schools, enrolments,
   payments, invoices, certificates, notifications, audit logs, settings, chat, forum, sheets, mentor sessions,
   assessments, outbox and email logs. Child rows (sections, contents, progress) inherit through their parent but should
   carry the column too, for indexing and RLS.
2. **Uniqueness per org:** `users.email`/`username`, `courses.slug`, `categories.name/slug`, `schools.code`,
   `invoices.invoiceNumber` become `@@unique([organizationId, …])`.
3. **Tenant resolution** in one middleware (host name → org; JWT carries `orgId`, checked against the host), and a Prisma
   extension that injects `organizationId` into every query. Back that with **Postgres row-level security** (`SET
   app.org_id` per transaction) so a forgotten filter fails closed. Note: RLS session variables need care with
   pgbouncer transaction pooling (set them inside each transaction).
4. **Roles:** today's `ADMIN` becomes org admin; add a platform `SUPER_ADMIN` outside any org.
5. **Per-tenant storage prefix** (`orgs/<orgId>/courses/...`), per-tenant cache keys (`lms:<orgId>:...`), per-tenant
   rate limits.
6. **Migration path:** create one org for Derivion, backfill `organizationId` on all rows, then add `NOT NULL` and the
   composite uniques. Every step is additive and reversible, done with a backup taken and a dry run on a copy.

The caches added in this round are keyed by user or lesson id (globally unique UUIDs), so they stay correct under
multi-tenancy.

### Estimated savings

| Change | Effect |
|---|---|
| This round (code) | −50% to −66% DB round trips on the hottest requests; −89% catalog bytes; ~2× viewer capacity on the same pool; zero background-tab polling. Mostly latency and headroom: it postpones any instance upgrade. |
| Pool to 15 (config) | ≈ 3× the request capacity of the same instance, at no cost |
| CloudFront | ≈ $110/month (1 TB free) plus ~4% cheaper per GB beyond that; faster video start in India |
| HLS 720p default | ≈ 40–55% of video egress (≈ $800/month in the 1,000-learner example) |
| Mumbai co-location | ≈ 15% of EC2 cost, and the largest latency win |
