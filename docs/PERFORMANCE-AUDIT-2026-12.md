# LMS performance, video streaming and scalability audit — December 2026

Follows the November audit (`docs/PERFORMANCE-AUDIT.md`). That round already cut database round trips, added API gzip,
stopped hidden-tab polling and fixed CORS (commit `fe775f9`); those findings are not repeated here. This report
covers what the new brief adds: video streaming, the single-server process model, the loading experience,
monitoring, load testing and cost.

**Status: audit only. No code, configuration or AWS resource has been changed.** Section 9 lists the decisions
needed before implementation.

## 0. How this was measured, and what could not be

- Public production endpoints timed by phase from the dev machine in India (DNS / TCP / TLS / first byte), 3 runs each.
- TLS ALPN negotiation against `lms.derivion.in`, to see which HTTP versions nginx offers.
- The real video library: read-only `SELECT`s on production (the local `.env` points at it), then `ffprobe` and
  MP4 atom reads on short-lived signed URLs (header bytes and range requests only; nothing written).
- Code review of the backend, frontend, worker and deploy files.

**Not measured: anything on the server itself.** SSH to `3.25.147.4:22` timed out again (as on 27 Nov). The
security group most likely admits another IP only. CPU count, RAM, current memory use, the nginx config and the
systemd units are therefore **unknown**, and the worker counts in this report are conditional on them. Section 9
asks for access.

## 1. Baseline measurements (3 Dec 2026)

| Measurement | Result | What it means |
|---|---|---|
| TCP connect to the server | 0.40 s | one network round trip India ↔ Sydney ≈ 0.4 s |
| TLS 1.3 complete | 0.80 s | +1 round trip |
| `/api/health` (no database work), new connection | **1.20 s** | 3 round trips of pure network, before any app work |
| Catalog `/api/courses`, cache miss | **4.29 s** | first request after the cache expired (DB in Seoul) |
| Catalog, cached | 1.18 s | network-bound |
| Course page HTML | 1.2 s, 2.7 KB gzip, prerendered (`x-nextjs-cache: HIT`) | server rendering is not the problem |
| HTTP version offered by nginx | **HTTP/1.1 only** (h2 not offered) | each page's 20+ JS chunks queue on ≤ 6 connections |
| Static JS caching | `max-age=31536000, immutable` + gzip | already correct |
| Video library | 7 lessons, 93.3 min, 1.87 GB, all MP4 | |
| Video encoding | all **1920×1080 H.264 High, 1.9–4.0 Mbps** (avg ≈ 2.7 Mbps ≈ 1.2 GB per viewing hour), AAC | one quality for every learner |
| MP4 layout | **all 7 have the index (`moov`) at the end** | the browser must fetch the end of the file before the first frame |
| Video start, measured from S3 | first 64 KB: 1.3 s; index at file end: +2.5 s; plus the 1.2 s API call for the URL | **≈ 4–5 s to first frame** |
| S3 throughput on this connection | 15.5 Mbps | fine here; a learner on 3–4 Mbps mobile data cannot sustain a 4 Mbps file |
| Production usage | 15 users, 2 enrolments, 0 progress rows | playback traffic today is close to zero |

## 2. Findings, ordered by impact on learners

### F1 — Video: one 1080p file per lesson, index at the end *(high)*
**Impact:** 4–5 s before playback starts. Learners on mobile data or under ~4 Mbps rebuffer repeatedly, and there is
no lower quality to fall back to. Every viewer downloads 1080p even in a small player.
**Cause:** files are served exactly as uploaded (`contentController.uploadContent` / `completeContentMultipart`), from
S3 Sydney through presigned URLs. No transcoding, no faststart, no CDN.
**Fix:** HLS adaptive streaming, 240/360/480/720p (section 4). Immediate stop-gap option: remux the 7 existing files
with `-movflags +faststart` (no re-encode, quality unchanged). That saves ~2.5 s of start time for each.

### F2 — Network distance and HTTP/1.1 *(high, free to improve)*
**Impact:** every new connection costs ~1.2 s before the server does anything. Page loads open several connections.
**Cause:** the server is in Sydney, and nginx does not offer HTTP/2.
**Fix (this project):** HTTP/2, TLS session resumption, upstream keep-alive in nginx. These remove repeated handshakes,
but not the distance. **The largest remaining lever** is co-locating EC2 + S3 + Supabase in Mumbai, as recommended on
27 Nov. That stays out of scope unless you approve it (it is cheaper, not more expensive).

### F3 — Video duration is never recorded at upload *(medium, correctness)*
All 7 videos have `duration = NULL`, so course totals show 0. Duration is saved only when an admin or teacher later
**plays** the lesson (`syncDuration` in the player). The HLS pipeline fixes this: the transcode job reports the exact
duration. Until then, the upload form can read it from the file in the browser.

### F4 — The API runs as a single process that also runs scheduled jobs *(medium)*
- One process: a CPU-heavy admin action (bulk import does bcrypt cost 12 per row, inside the request; Excel/PDF
  export) blocks every learner's request on the same event loop while it runs.
- `startCleanupScheduler()` runs inside the API (`server.js`). Under PM2 cluster mode it would run once **per
  worker**. The audit-log purge warning reads and then writes a setting non-atomically, so admins could get duplicate
  warning emails. It must move to the existing single worker process before clustering.
- `ensureBucketCors()` also runs per process at startup: harmless, but should run once.
- The rest is cluster-safe. Sessions are JWT plus database-backed refresh tokens; there are no WebSockets (chat
  polls); rate limits and the auth cache use Redis. The one caveat: if Redis is down, each process falls back to its
  own memory, so rate limits become per worker and a deactivated user could stay cached for up to 20 s on another
  worker. Acceptable, but it means Redis must be supervised.
- The legacy single-request upload path (`multer.memoryStorage`, 2 GB limit) can hold a whole video in RAM. With
  several workers that risk multiplies. The UI normally uses direct-to-S3 multipart, so the limit should drop to
  ~200 MB.

### F5 — Loading, error and duplicate-submit gaps *(medium)*
What exists: most pages already show skeletons while loading (shared `.skeleton` CSS), and the player has a
buffering spinner and a retry screen.
Gaps:
- **API failures look like "no data".** The learner dashboard, My Courses and the catalogue `catch(() => {})` and
  then render the empty state. A learner with a failed request sees "no courses yet".
- **No route-transition feedback.** No `loading.tsx` anywhere, and no top progress bar. All 48 pages are client
  components that fetch after mounting, so a slow navigation shows the old page, then a skeleton.
- **Buttons without busy state** on several async actions, e.g. the admin course builder's *Add section*, *Add
  lesson* and *Save title*, course delete/publish, and admin dashboard actions. A double click can create two
  sections or lessons.
- **No shared primitives.** Each page has its own spinner/disabled logic (5 different spinner styles found). There
  is no reusable Button `loading` state, Spinner, Skeleton set or error-with-retry block.

### F6 — Monitoring is minimal *(low cost to fix)*
Winston logs, morgan access logs and optional Sentry. No latency percentiles, no event-loop lag, no Web Vitals, no
video start/rebuffer metrics. `deploy/aws/cloudwatch-agent.json` exists; whether it is installed is unknown.

### Already good (left alone)
Video bytes bypass EC2 (direct S3 range requests). Lessons use enrolment-checked, stable windowed signed URLs.
Static assets are immutable-cached and gzip is on. Payments are idempotent. Catalog and course structure are cached
in Redis with invalidation. The worker uses `FOR UPDATE SKIP LOCKED`. Hidden tabs stop polling. Upload progress
already exists for direct multipart uploads.

## 3. Cost model (prices as known; confirm in the AWS Pricing Calculator before provisioning)

Inputs from real data: **93 min of video so far, all uploaded in November** (≈ 93 min/month if that pace continues).
Today's files average **≈ 1.2 GB per viewing hour**. Viewing volume today is close to zero (0 progress rows), so the
table shows three volumes.

### One-off and per-upload transcoding

| Option | Per source minute (4 renditions, 3 SD + 1 HD) | Existing 93 min | At 93 min uploaded/month | At 10 h uploaded/month |
|---|---|---|---|---|
| **MediaConvert** (Basic tier, ~$0.0075/min SD, ~$0.015/min HD, Sydney slightly higher) | ≈ $0.04 | ≈ **$4 once** | ≈ **$4/month** | ≈ $24/month |
| FFmpeg on the admin's own PC (ffmpeg 9.0.2 is installed on this machine) | $0 | $0 | $0 | $0, but manual, and not wired into the upload button |
| FFmpeg on Fargate Spot / a spot instance per job | ≈ $0.001–0.002 | < $1 | < $1 | ≈ $1–2, plus a container image, a task definition, IAM and more failure modes |
| FFmpeg on the LMS EC2 | — | — | — | **rejected**: competes with learner traffic on one small box |
| Lambda + FFmpeg | — | — | — | rejected: 15-minute limit; a 30-min 1080p source with 4 renditions does not fit reliably |

**Recommendation: MediaConvert.** At the real volume it costs about the price of a coffee a month, needs no server
or image to maintain, and nothing runs on EC2. The local-FFmpeg path is worth keeping only as a documented
emergency fallback. Duplicate conversions are prevented: each source file is transcoded once per stored source key,
re-uploads replace it, and outputs are never regenerated on playback.

### Storage (S3 Standard, Sydney ≈ $0.025/GB-month)
HLS ladder ≈ 2.4 GB per source hour (all renditions together) → existing library ≈ 3.7 GB ≈ **$0.10/month**;
originals 1.87 GB ≈ $0.05/month. Negligible; no lifecycle tiering needed yet.

### Delivery (the cost that grows with learners)

Assumptions: HLS delivered average ≈ 0.7 GB/viewing hour (720p ≈ 2 Mbps for lecture content, lower renditions on
slow links), against today's ≈ 1.2 GB/h. CloudFront always-free tier: 1 TB/month and 10 M requests; S3 → CloudFront
transfer is free. Beyond that, India edge ≈ $0.109/GB. S3 direct to internet ≈ $0.114/GB.

| Viewing hours / month | Today (MP4 from S3) | HLS via CloudFront | HLS from S3, no CloudFront |
|---|---|---|---|
| 100 | ≈ $14 | **$0** (free tier) | ≈ $8 |
| 1,000 | ≈ $137 | **$0** (≈ 700 GB, inside the free TB) | ≈ $80 |
| 10,000 | ≈ $1,370 | ≈ **$655** (+ requests beyond 10 M) | ≈ $800 |

Requests: 6-second segments ≈ 650 requests per viewing hour, so the free 10 M requests cover ≈ 15,000 viewing
hours/month.

### Total recurring cost change

| Item | Change |
|---|---|
| EC2 | **$0**: same instance, no upgrade |
| PM2, nginx, loading system, frontend/backend work | $0 |
| Redis | $0: already running locally in production |
| MediaConvert | ≈ $4/month at the current upload pace (+ ≈ $4 one-off backfill) |
| CloudFront | $0 until ≈ 1 TB/month (≈ 1,400 viewing hours); cheaper than today's S3 egress at every volume |
| CloudFront TLS certificate (ACM) and Route 53 / DNS record | $0 (ACM free; DNS stays with your current provider) |
| Job completion | $0: the existing worker polls MediaConvert `GetJob` (free API), so no EventBridge, SQS or webhook needed |
| Monitoring | $0 with the in-app approach in section 6; CloudWatch agent optional (≈ $3–10/month for logs and metrics) |
| **Net** | **≈ +$4/month now**, and lower than today once learners actually watch video |

## 4. Proposed video architecture

```
Admin browser ──multipart (presigned)──► S3  source/<contentId>/<uuid>.<ext>    (private; never served)
      │ complete
      ▼
API: validate (extension + MIME + magic bytes via S3 range read), record status UPLOADED → QUEUED,
     CreateJob (idempotency token = contentId + source key)          ──► MediaConvert (Sydney)
                                                                           │ reads source/, writes
Worker (existing process, every 30 s while jobs are pending): GetJob       ▼
     COMPLETE → verify master + variant playlists exist and list segments → READY, save duration
     ERROR → FAILED with MediaConvert's message (admin can retry)
                                                         S3  hls/<contentId>/<jobId>/master.m3u8, 240p…720p
Learner ──GET /student/content/:id (enrolment check, unchanged)──► API sets CloudFront signed cookies
          scoped to Path=/hls/<contentId>/ (≈ 2 h), returns the master playlist URL
Learner ──HLS──► CloudFront media.lms.derivion.in (OAC; only /hls/* routed; signed cookies required) ──► S3
```

- **Statuses:** `UPLOADING → UPLOADED → QUEUED → PROCESSING → READY | FAILED`, stored on the lesson (additive
  migration). A lesson is playable as HLS only when READY.
- **Backward compatible:** existing lessons have no HLS status and keep playing their MP4 exactly as today until
  backfilled. If a re-upload fails processing, the previous READY version keeps playing.
- **Ladder:** H.264 (QVBR, capped bitrates ≈ 240p 400k / 360p 800k / 480p 1.2M / 720p 2.2M), AAC 96 kbps, 6 s
  segments with a 2 s closed GOP, so quality switches are seamless. **No upscaling:** the source resolution is read
  before the job (from the browser at upload, with a server-side header read as a cross-check), and renditions above
  it are omitted. Max 720p always.
- **Caching:** outputs live under a per-job prefix and never change, so playlists and segments are cached at the edge
  for a year, and **no invalidations are ever needed**. Cookies and query strings are kept out of the cache key.
- **Original files:** stay under `source/` in the private bucket. No CloudFront behaviour routes there, and learners
  never receive a URL for them.
- **Player** (the existing `CustomVideoPlayer`, same design and controls): `hls.js` loaded on demand only for HLS
  lessons (not in the initial bundle). Safari/iOS use hls.js via ManagedMediaSource where available, native HLS
  otherwise. A **Quality** menu (Auto / available renditions only) sits next to Speed. Auto is the default; a manual
  choice persists in localStorage and switches without restarting or losing position. ABR starts at a conservative
  estimate for Indian mobile networks, caps quality to the player size, and keeps a 30 s forward buffer. Network
  errors retry; an expired cookie re-requests the lesson and resumes at the same second. The buffering spinner shows
  only while actually stalled, and controls stay usable.
- **Admin UI:** the existing upload progress bar, then a status badge (Queued / Processing / Ready / Failed + Retry)
  that refreshes while processing.
- **IAM (least privilege):** a MediaConvert role that can read `source/*` and write `hls/*` only. The app's key gets
  `mediaconvert:CreateJob`, `GetJob` and `iam:PassRole` on that role.
- **Honest limit:** signed cookies stop direct and shared-link access. A logged-in learner can still screen-record.
  AES-128 HLS encryption can be added later at no AWS cost.
- **If CloudFront is not approved:** HLS still works through the API, which rewrites playlists with presigned S3
  segment URLs. Setup cost is $0, but every byte is billed at S3's higher rate and nothing is edge-cached.

## 5. Single-EC2 plan (conditional on the real CPU/RAM; needs SSH)

- **PM2 cluster for the API only.** Worker count = min(vCPUs, what RAM allows after Next.js, the worker, Redis and the
  Operations app). On a 2 vCPU / 2 GB box (the size the deployment guide uses for Operations) that is **2 API
  workers**. The main gain is that one heavy admin request no longer stalls everyone, plus zero-downtime reloads.
  Throughput is not the gain: CPU is not today's constraint, the network and database round trips are. Next.js stays
  a single process; the worker stays single. Cleanup jobs move to the worker first (F4). Graceful shutdown closes the
  HTTP server, waits for in-flight requests, then disconnects Prisma; `max_memory_restart` and `kill_timeout` are
  set; logs carry the worker id.
- **Process manager change.** The LMS runs today as systemd units `derivion-lms-backend/-frontend/-worker`, and PM2
  is used by the Operations app on the same box. The plan moves only the LMS **backend** into PM2 cluster mode
  (`ecosystem.config.js`, PM2 started by systemd), and leaves the Operations PM2 apps untouched. Rollback:
  `pm2 delete lms-api && sudo systemctl enable --now derivion-lms-backend`.
- **Database pool:** per-worker `connection_limit` sized so (API workers × limit) + worker stays inside the Supabase
  pooler's client limit (e.g. 2 × 10 + 5). The 27 Nov pool fix (5 → 15) has to be checked on the server.
- **nginx:** `http2 on`, TLS session cache and tickets, upstream `keepalive` to Node, gzip for JSON/JS/CSS/SVG,
  proxy buffering tuned, `client_max_body_size` matched to the upload limits, `limit_req`/`limit_conn` zones as an
  outer shield in front of the app's Redis rate limits, correct `X-Forwarded-For`/`X-Real-IP`, worker settings from
  the real core count. The current config is read first and saved; `nginx -t` runs before any reload.

## 6. Frontend, backend and monitoring plan (no cost)

- **Loading system:** shared `Spinner`, `Button` with a `loading` prop (same size, disabled while busy, restores on
  error), `Skeleton` primitives built on the existing `.skeleton` style, an `ErrorState` with Retry, a thin top
  route-progress bar in brand colours, and `loading.tsx` for the main route groups. Then a pass over every page and
  async button listed in F5. No visual redesign.
- **Data fetching:** learner pages distinguish *failed* from *empty*. Independent requests run in parallel where they
  are not already. Navigation prefetch keeps the current Next behaviour.
- **Backend:** duration captured at upload (F3); multer in-memory limit lowered (F4); SVG removed from image uploads
  (security finding S5, 27 Nov). Optional: bulk import moved to the worker so a 500-row import does not run inside one
  HTTP request.
- **Monitoring ($0):** API p50/p95/p99 per route, requests per second, error rate, event-loop lag
  (`monitorEventLoopDelay`) and memory, aggregated across workers in the existing Redis and shown on an admin-only
  endpoint. Web Vitals (LCP, INP, CLS, FCP) and video start time, rebuffer count and playback errors posted (sampled,
  no personal data) to the existing client-report endpoint. Sentry stays optional.

## 7. Load testing

k6 scripts (committed under `loadtest/`) for: logins, dashboard, catalogue, course detail, lesson open, progress
heartbeat, enrolment (test-mode only), admin lists, and a separate CloudFront segment test. Stages: 25 → 50 → 100 →
250 → 500 → 1,000 users, stopping when p95 or errors cross the threshold, with server CPU/RAM, Supabase connections
and event-loop lag recorded at each stage.

**Constraint:** there is no staging environment. Production shares its Supabase database with the Operations app,
and the local `.env` points at production. A 500–1,000-user test against production would load Operations too and
write test rows. This needs your decision (section 9).

## 8. Risks and rollback

| Change | Risk | Rollback |
|---|---|---|
| nginx tuning | a typo takes the site down | `nginx -t` before reload; the previous file is kept and restored with one `cp` + reload |
| PM2 cluster | a duplicate scheduled job; memory pressure | cleanup moved to the worker first; `pm2 delete lms-api` + re-enable the systemd unit |
| HLS migration | a processing failure hides a lesson | additive columns; lessons without READY HLS keep their MP4; the feature flag `VIDEO_HLS=off` restores the old path |
| CloudFront cookies | cookie or CORS misconfiguration blocks playback | the player falls back to the MP4 path for legacy lessons; env vars removed = S3 presigned as today |
| Loading/UI pass | layout shift on buttons | fixed-size busy states; screenshots before and after on the main pages |

No production deploy, migration, AWS resource or data change happens without your go-ahead. Rollback steps go into
the deployment notes for each phase.

## 9. Decisions needed

1. **Server access.** SSH from this machine times out (port 22). Either add this machine's IP to the security group
   temporarily, or run the read-only inspection command yourself and paste the output. Worker counts and nginx values
   depend on it.
2. **Video pipeline costs.** Approve MediaConvert (≈ $4 one-off backfill + ≈ $4/month at the current pace) and
   CloudFront ($0 under ~1 TB/month; needs a DNS record such as `media.lms.derivion.in` and an ACM certificate).
3. **Stop-gap.** Remux the 7 existing MP4s with faststart now (≈ 2.5 s faster start, no quality change; files
   replaced in place after a backup copy)? Or wait for HLS?
4. **Load testing target.** Production in a quiet window with dedicated test accounts and a cap of ~250 users? Or a
   temporary staging copy (a small temporary EC2 + Supabase branch; costs a few dollars for a day)? A 1,000-user test
   on production is not advisable while it shares a database with Operations.

### Proposed order once approved

1. Free, low-risk: nginx (HTTP/2 etc.), cleanup → worker, PM2 cluster, graceful shutdown, pool check. *(needs 1)*
2. Loading system and failed-vs-empty states; busy buttons. *(no dependency)*
3. Duration-at-upload fix, upload limits, monitoring endpoints and Web Vitals. *(no dependency)*
4. HLS pipeline + player quality menu, behind a flag; backfill the 7 videos. *(needs 2)*
5. Load tests, before/after report, deployment and rollback notes. *(needs 4)*

Steps 2 and 3 can start immediately without any approval for spending or server access.
