# Phase 3: pre-deployment report (6 Dec 2026)

**Status: nothing deployed.** Everything below was checked read-only on production or locally. The deployment
waits for your approval of this report and of the items in section 10.

## 1. Production as it is now (recorded 6 Dec, 16:58 UTC)

| | |
|---|---|
| Commit | `fe775f92d4e9d9a0dca736a954ff36e5d084c70c` (27 Nov, "Performance audit…"), branch `main`, clean working tree |
| Frontend build | BUILD_ID `jS5eung3cJtbOkSlllo5l`, built 27 Nov 07:08 UTC, 150 MB |
| Runtime | Node v24.22.3, npm 11.19.1, Next.js 16.3.8, Prisma client 5.22.0 |
| Lock files | backend `83202cefd597…`, frontend `d4479a2edbe6…` (sha256 prefixes). **Identical in the target commit** |
| Services | backend, worker, nginx and Redis active since 3 Dec 06:48 UTC; frontend since 3 Dec 09:52 UTC (localhost drop-in). 0 restarts, 0 errors in 72 h |
| Host | load 0.00; 7-day CPU average 0.22 % user, 99.6 % idle; RAM 768 MB used, 1,137 MB available; swap 0; disk 7.5 of 29 GB (27 %) |
| Database | Prisma `SELECT 1` from the server: OK (1.5 s including connection setup to Seoul) |
| Required settings (names only) | all 22 checked keys present: database, JWT, AWS, Redis, Razorpay, SMTP, integration, queue, `CLIENT_URL`, `NODE_ENV`, `PORT`. `LISTEN_HOST` is unset, as expected before deploy |
| Security updates | now 21:30 UTC + up to 30 min. Ran 4 Dec 21:52 and 5 Dec 21:45 UTC (03:22 and 03:15 IST); nothing to install either time |

## 2. Target and commit history

**Target commit: the docs commit containing this report**, on top of `33f69d9` on branch
`perf/phase-2-upload-completion`.

- **The branch fast-forwards from production.** `origin/main` = local `main` = production = `fe775f9`; the branch is a
  straight line on top of it, with no merges.
- **Every change is included exactly once.**
  - Phase 1's branch tip (`b614ecd`) is an ancestor of Phase 2.
  - No change appears twice: duplicate patch-id check = 0.
  - Deploying only the Phase 2 branch therefore includes all of Phase 1.
- **Not included:** the remote branch `feature/learner-lifecycle-integration` (31 Oct) is already fully merged into
  main (0 commits ahead), so it neither needs deploying nor gets reverted.

| # | Commit | Content |
|---|---|---|
| 1 | `adaafc0` | Phase 1 code: loading, error and busy states, route progress, skeletons, debounced search, shared fetches, upload duration |
| 2 | `10ab7dc` | docs |
| 3 | `b614ecd` | inspection script fix |
| 4 | `6d20ed5` | Phase 2: upload retry, idempotent completion, path validation, no proxy fallback |
| 5 | `c7d4139` | `LISTEN_HOST` support in server.js; nginx and systemd files; docs |
| 6 | `ce6ef14` | LF line endings for `deploy/` |
| 7 | `fbb7a7a` | docs |
| 8 | `33f69d9` | frontend test script runs on Node 22/24 (affects only `npm test`) |
| 9 | (this report) | docs |

## 3. Scope check: no unrelated changes

72 files changed: 30 frontend pages, 14 components, 6 frontend lib files, 5 backend source files (+2 test files),
plus deploy files, docs and config. Checked:

- **Payments, auth, enrolment, webhooks, integrations, emails, worker, middleware: no backend changes.**
- Only two admin pages in those areas are touched, both UI-only:
  - `admin/payments`: debounced search; spinner on the existing Refund button. The refund call and its rules are unchanged.
  - `admin/emails`: debounced search.
- **Backend changes, limited to uploads and the listen address:**
  - `aws.js`: new read-only `getObjectSize`;
  - `services/multipartCompletion.js`: new;
  - `contentController.js` and `courseController.js`: completion and init behaviour;
  - `server.js`: optional `LISTEN_HOST`.
- **`AppLayout` "passive" mode** is used only by the new `loading.tsx` screens, where it skips redirects, profile refresh
  and page-view logging. The real page still does all of these, so the audit log doesn't get duplicates.

## 4. Database

**No migration is needed.** Nothing changed under `backend/prisma` (schema and migrations are identical to production).

New code writes only existing columns:

- `contents.duration`, `s3Key`, `cloudFrontUrl`, `fileSize`, `mimeType`, `isPublished`;
- `courses.previewVideo`, `totalDuration`, `totalLessons`.

The old code can read everything the new code writes, so rolling back the code needs no data step.

## 5. Dependencies and Node.js compatibility

- **No dependency changes.** Both lock files are unchanged, so **no `npm ci`**. `frontend/package.json` only gains a
  `test` script.
- **Backend tests: 78/78 pass on Node 24.23** (the same major version as production) **and on Node 26.13**.
- **Frontend tests: 7/7 pass** on Node 22, 24 and 26. The test script originally failed on Node 24, which doesn't
  accept a folder argument; fixed in `33f69d9`, and it affects tests only.
- **TypeScript:** clean.
- **ESLint:** 17 warnings, 0 errors. Same as production's code, under the CI limit of 25.
- **`next build`:** passes; 43 static pages.
- **Real S3**, checked on 3 Dec with a 1 KB temporary object (deleted):
  - a repeated completion is accepted;
  - completing an aborted upload → 409;
  - no leftovers: `tmp/` holds 0 objects.

Local tests passing doesn't prove production is ready, so the deployment adds production checks at every stage
(section 7).

## 6. Deployment scripts and procedure: what can and cannot be touched

- **There are no automatic deploy scripts:** no `postinstall`, `prebuild` or migration hooks, and the backend starts with
  `node server.js`. The steps in section 7 are run by hand, one at a time.
- **They don't touch production data or secrets:**
  - `.env` files are only copied to a backup, never written;
  - `git pull --ff-only` refuses to run if the server's checkout has local changes or main has diverged;
  - no command touches the database;
  - the backups go to new, time-stamped folders, so nothing existing is overwritten.
- **On every startup (unchanged behaviour)**, the backend:
  - sets the bucket's CORS rules from the production `CLIENT_URL`;
  - starts the existing cleanup scheduler, which purges expired tokens.
- **Backend localhost binding:**
  - `server.js` binds to `LISTEN_HOST` when it is set (tested: `127.0.0.1` gives IPv4 loopback; unset keeps today's
    behaviour).
  - The drop-in adds `Environment=LISTEN_HOST=127.0.0.1` without removing anything. `EnvironmentFile=backend/.env`,
    `NODE_ENV`, the working directory and the user stay as they are.
  - dotenv does not override variables systemd has already set.
  - nginx uses `127.0.0.1:5000` (upstream `lms_backend`); the Operations app uses `LMS_API_URL=http://127.0.0.1:5000`.
    Both keep working.

## 7. Deployment procedure (only after approval)

**When:** a quiet period. Traffic is light all day; the quietest hours in the logs are 13:00–17:00 and
23:00–02:00 IST. Avoid 03:00–03:30 IST (security updates). Proposed: **23:00 IST**.

**Expected interruption:**

- API: about 5 s, while the backend restarts.
- Pages: about 1 s, while the frontend restarts.
- During `next build` (about 1–3 min) the running frontend keeps serving, but a page not yet loaded since its last
  restart can fail to load until the restart. This is how previous deploys worked too.

**Stage 0: on the development machine** (needs your approval to push):

```bash
git push origin perf/phase-2-upload-completion:main     # fast-forward only; refused if main has moved
```

**Stage 1: backup of the current release** (server):

```bash
set -eu
STAMP=$(date -u +%Y%m%d-%H%M%S); B=~/backups/lms-deploy-$STAMP; mkdir -p $B; echo $B
cd ~/apps/Derivion-lms
git rev-parse HEAD > $B/rollback-commit.txt               # fe775f92...
cp -a frontend/.next $B/frontend-next-prev               # 150 MB: rollback without rebuilding
cp -p backend/.env $B/backend.env.bak; cp -p frontend/.env.production $B/frontend.env.production.bak; chmod 600 $B/*.bak
systemctl cat derivion-lms-backend derivion-lms-worker derivion-lms-frontend > $B/units.txt
free -m > $B/mem-before.txt; df -h / >> $B/mem-before.txt
```

**Stage 2: code:**

```bash
git pull --ff-only origin main
git log --oneline -1                                      # must be the target commit
git diff --stat fe775f9 HEAD -- backend/prisma backend/package-lock.json frontend/package-lock.json   # must be empty
```

**Stage 3: backend and worker** (no dependency install: lock files unchanged):

```bash
sudo install -D -m 644 deploy/systemd/derivion-lms-backend.service.d/listen-localhost.conf \
     /etc/systemd/system/derivion-lms-backend.service.d/listen-localhost.conf
sudo systemctl daemon-reload                              # may also start apt-daily's package-list refresh (seen on 3 Dec; harmless)
systemctl show derivion-lms-backend -p Environment --value | tr ' ' '\n' | sed 's/=.*//'   # NODE_ENV, LISTEN_HOST
sudo systemctl restart derivion-lms-backend
sleep 6; systemctl is-active derivion-lms-backend
ss -ltn | grep ':5000 '                                   # must be 127.0.0.1:5000 only
curl -sf http://127.0.0.1:5000/api/health && curl -sf -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health
(cd backend && timeout 30 node -e 'require("dotenv").config({quiet:true});const{PrismaClient}=require("@prisma/client");const p=new PrismaClient();p.$queryRaw`SELECT 1`.then(()=>{console.log("db ok");return p.$disconnect()})')
sudo journalctl -u derivion-lms-backend --since -2min --no-pager | tail -15   # "listening on 127.0.0.1", Redis connected, CORS set
sudo systemctl restart derivion-lms-worker
sleep 5; systemctl is-active derivion-lms-worker; sudo journalctl -u derivion-lms-worker --since -1min -p warning --no-pager
```

If any check fails, run the rollback (section 9).

**Stage 4: frontend:**

```bash
(cd frontend && /usr/bin/time -v npm run build 2>&1 | tail -25)   # watch "Maximum resident set size"; build must succeed
cat frontend/.next/BUILD_ID
sudo systemctl restart derivion-lms-frontend
sleep 3; systemctl is-active derivion-lms-frontend; ss -ltn | grep ':3000 '   # 127.0.0.1:3000
for p in /login /dashboard /courses; do curl -s -o /dev/null -w "$p %{http_code}\n" https://lms.derivion.in$p; done
```

If the build fails, the old build is still running and nothing has been restarted; restore it with
`rm -rf frontend/.next && cp -a $B/frontend-next-prev frontend/.next` and roll back the code (section 9).

**Stage 5: verification:**

```bash
systemctl is-active derivion-lms-backend derivion-lms-worker derivion-lms-frontend nginx redis-server
pm2 list                                                  # Operations: online, restarts unchanged (read-only)
sudo journalctl -u derivion-lms-backend -u derivion-lms-worker -u derivion-lms-frontend --since -10min -p warning --no-pager
sudo tail -n 30 /var/log/nginx/error.log; sudo awk '$9 ~ /^5/' /var/log/nginx/access.log | tail
free -m; df -h /
```

Then the tests in section 8, and the performance measurements again with the same scripts.

Only the three LMS services are restarted. nginx, Redis, PostgreSQL, the Operations processes and the instance are not.

## 8. Post-deployment tests

**Needs your decision.** There is no staging database and I have no LMS credentials (and shouldn't hold real ones). Proposed:

- **Test accounts:** one STUDENT, one TEACHER, plus an ADMIN account for the scripted upload tests. Either you create them,
  or you approve me creating test student and teacher accounts. Put their logins in a local file I read but never print
  (`.test-accounts.env`, gitignored); I'll add the gitignore entry.
- **Learner login code:** individual learners may be asked for an emailed one-time code at login. Use a test address
  whose inbox you can see, or tell me the code when asked.
- **Test data:**
  - one **unpublished** course "ZZ Phase 3 test (do not publish)", with one section;
  - test lessons created there, and synthetic test videos I generate with ffmpeg (a colour pattern with a tone; about
    5 MB and about 150 MB), no real content;
  - removed afterwards: deleting a lesson also deletes its S3 file. I'll verify that afterwards.
- **No real payments or enrolment changes.** The test student is enrolled only in the free test course, if that is
  possible without payment. Payment visibility is checked by viewing the admin payments page only.

**What I will test, and how:**

| Area | Checks | How |
|---|---|---|
| Student | login and logout, dashboard, My Courses, course and lesson navigation, playback, progress saved, resume position, error and retry state | headless Chrome with the test student, plus your manual check of the ✅ items in `DEPLOY-PHASE-1-2.md` |
| Teacher | login, dashboard, students; course and lesson management, preview video and uploads where teachers have access | test teacher |
| Admin | dashboard and reports, course builder, users, schools, upload and replacement, publishing (test course only), payments and enrolments (view only) | test admin |
| Uploads | small and large upload; a part failure retried; completion request sent twice; S3 object size checked; playback after upload; failed upload leaves no record and no orphan parts | API script with the test admin (the same calls the browser makes), plus one browser upload |

## 9. Rollback

There are no database changes to undo. Rollback takes about 2 minutes.

```bash
B=~/backups/lms-deploy-<STAMP>
cd ~/apps/Derivion-lms
git reset --hard "$(cat $B/rollback-commit.txt)"                       # code (backend, worker, frontend) -> fe775f9
rm -rf frontend/.next && cp -a $B/frontend-next-prev frontend/.next    # previous frontend build
sudo rm -f /etc/systemd/system/derivion-lms-backend.service.d/listen-localhost.conf && sudo systemctl daemon-reload   # backend binding
sudo systemctl restart derivion-lms-backend derivion-lms-worker derivion-lms-frontend
ss -ltn | grep -E ':(3000|5000) '; curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health
```

- **Partial rollbacks:**
  - binding only: remove the drop-in, `daemon-reload`, restart the backend;
  - frontend only: restore `.next` and the frontend files from the previous commit
    (`git checkout fe775f9 -- frontend`), then restart the frontend.
- **GitHub:** after a rollback, revert the commits on `main`. Never force-push.
- **Keep:** the backup folder until the new release is verified for at least a week, and the S3 faststart backups
  (`backups/2026-12-03-pre-faststart/`, 7 objects, 1.87 GB).
- **Infrastructure from 3 Dec** (nginx, frontend binding, update timer) has its own rollback in `DEPLOY-PHASE-1-2.md`,
  section 6.

## 10. Baseline performance (before deployment, 6 Dec, from India)

Measured from the development machine, with the same scripts to be rerun after deployment.

**Pages** (headless Chrome, median of 3; "cold" = empty cache, connection already open):

| Page | Cold: DOM ready / load / data loaded | Warm: load / data loaded | Transfer cold |
|---|---|---|---|
| `/login` | 990 / 1,551 / 1,893 ms | 679 / 991 ms | 340 KB, HTTP/2 |
| `/courses` (catalogue) | 1,193 / 2,981 / 3,328 ms | 439 / 1,038 ms | 324 KB |
| `/` | 609 / 989 / 2,227 ms | 387 / 798 ms | 313 KB |

**API** (time to first byte, new connection each time, median of 7):

- `/api/health` 0.92 s;
- `/api/courses?limit=12` 1.18 s;
- categories 0.94 s;
- each of the 12 course detail endpoints 0.89–0.96 s.

About 0.84 s of each is connection setup from India. Signed-in dashboard timings need the test accounts, so they
will be measured just before the deploy.

**Video start** (Chrome, the app's signed URLs, two runs): 2.5–2.8 s for the first video (new connection to S3),
0.5 s for the next. Video delivery doesn't change in this deployment, so this is a control measurement.

**Uploads** (all retained logs, since 22 Nov): 2 direct uploads, 2/2 completed (HTTP 200). 0 upload errors in the
backend journal (kept since 28 Oct).

**Server:** CPU 0.2 % average; RAM 768 MB used, 1,137 MB available; disk 27 %; 0 5xx in 793 requests; 0 errors and
0 restarts in 72 h.

## 11. Findings that are not part of this deployment

1. **Three unfinished uploads from 5 Oct are still in S3:** 0.59 GB of parts, about $0.014/month. They come from before
   the Phase 2 fix. The bucket has **no lifecycle rule** to clean such leftovers automatically.
   - Proposed for later approval: abort these three, and add a rule removing incomplete uploads after 7 days.
     The rule is free, and the IAM permission may need adding.
2. **Starting the backend locally changes the production bucket's CORS rules** (from the local `CLIENT_URL`). Anyone
   running the backend locally with the default settings breaks production uploads until production restarts.
   - Worth a small code change later: skip the CORS update outside production, or merge origins instead of
     replacing them.
3. **Operations site:** its main JS is served uncompressed (391 KB). Out of LMS scope.
