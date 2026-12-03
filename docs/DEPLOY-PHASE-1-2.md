# Phase 1 + 2 deployment: contents, signed-in test checklist, backup and rollback

**Status: not deployed.** This deployment waits for (1) your sign-off on the checklist below and (2) your approval of
a quiet-period slot. Production runs `fe775f9`.

## 1. What a deployment contains

`origin/main` = local `main` = production = **`fe775f9`**. Branch `perf/phase-2-upload-completion` builds on it in a
straight line: no merges, and it fast-forwards from main. It **contains all of Phase 1**: `perf/phase-1-loading-and-video`
is an ancestor, so deploy only the Phase 2 branch, never both.

| # | Commit | Type | Content |
|---|---|---|---|
| 1 | `adaafc0` | code | Phase 1: loader, progress bar, skeletons, error states, busy buttons, debounced search, shared fetch, upload duration |
| 2 | `10ab7dc` | docs | audit, Phase 1 report, server inspection guide |
| 3 | `b614ecd` | script | inspect-server.sh ports fix |
| 4 | `6d20ed5` | code | upload completion retry/recovery, no proxy fallback |
| 5 | `c7d4139` | code + files | `LISTEN_HOST` in server.js; prepared nginx and systemd files; docs |
| 6 | `ce6ef14` | repo | LF line endings for `deploy/` |
| 7 | (docs commit containing this file) | docs | this checklist, status updates |

**Changes to deployment steps:**

| | |
|---|---|
| Database migrations | **none** (no changes under `backend/prisma`) |
| Dependencies | **none**: lock files unchanged, so no `npm ci`. `frontend/package.json` only gains a `test` script |
| Environment variables | **none required.** `LISTEN_HOST` comes from the backend systemd drop-in, applied with this deployment |
| Services to restart | backend, worker, frontend. Frontend needs `npm run build` first |
| Already live, independent of this deploy | nginx HTTP/2 and keep-alive, frontend on 127.0.0.1, security updates at 03:00 IST (applied 3 Dec) |

## 2. Where to test before deploying

There is no staging database. Any test of the new code that signs in reads and writes **production data**: the
local `backend/.env` points at the production Supabase database and S3 bucket. Two options:

**A. Recommended: run the new code on this development machine**, against production data, with safeguards. The
server is untouched, and anything that goes wrong affects only the test session.

- **Set `CLIENT_URL=https://lms.derivion.in,http://localhost:3000` for the local backend.** The backend sets the
  bucket's CORS rules from `CLIENT_URL` when it starts. With only `localhost`, it would remove the production site
  from the bucket CORS, and **production uploads would fail** until the production API restarted.
- Do not start the worker locally, so production emails and outbox messages are not sent twice.
- Use a dedicated **unpublished test course** and **test accounts** (learner, teacher). No real payments: only
  check that checkout opens.
- I can set this up on request: start both apps with these settings and give you the local URLs.

**B. Deploy in a quiet period and test on production**, with the rollback in section 5 ready (about 2 minutes).

## 3. Signed-in test checklist

✅ = must pass before deploying. The rest are spot checks. Use DevTools → Network → "Offline" for the outage checks.

### Learner
- ✅ Log in (including OTP if prompted), refresh the page (session kept), log out.
- ✅ Dashboard and My Courses load. No double "Loading", no blank white page.
- ✅ Catalogue search: type quickly. Results update once after a pause; the spinner shows in the search box; filters
  and pagination work.
- ✅ Open an enrolled course and play a video. Check start time, seek, and that leaving and coming back resumes at
  the same position.
- ✅ Lesson progress and completion are saved; the course progress percentage updates.
- ✅ Course totals show the real length: Financial Acumen ≈ 40 min, ISFT Award ≈ 54 min.
- Open a PDF or document lesson; take a quiz or assessment; open the certificate verification page.
- Notifications: the bell, and "mark all read" (button shows busy, then clears).
- Bookmark a course; open a forum thread; fill a course sheet row.
- Enrol in a free course. For a paid course, check that Razorpay checkout opens, then close it.

### Admin
- ✅ Admin dashboard, courses list (search pauses before querying), users list (search, activate/deactivate).
- ✅ Course builder on the test course:
  - add, rename and delete a section;
  - add a lesson;
  - **double-click "Add section"**: only one section is created;
  - publish/unpublish lesson and course.
- ✅ **Upload a short video** (a few MB, then one of about 100 MB):
  - progress runs to 100 %;
  - the lesson shows its **duration** without anyone playing it;
  - it plays back.
- ✅ **Replace** that video: the new length replaces the old one.
- ✅ **Upload with an interruption:** start a ~100 MB upload; at about 30–50 % switch to Offline for ~5 s, then back
  Online. The upload continues and completes (parts are retried). It must not restart from zero or fail straight away.
- Upload a course preview video and a document lesson.
- Schools: add and remove a student, assign a course. Quizzes: publish, delete a question. Categories: delete an
  unused one.
- Payments page: open only. The Refund button shows a spinner when clicked, so **do not confirm a real refund**.
- Emails / audit pages load; search waits for a pause.

### Teacher
- Teacher dashboard; students list; remove a test student.

### Behaviour under failure (frontend)
- ✅ While on the dashboard, go Offline and reload: "Couldn't load …" with **Try again** (spinner while retrying),
  not "No courses yet". Back Online → Try again → data appears.
- Navigation: the thin progress bar appears on slower page changes. Course, user and school detail pages show a
  skeleton immediately.

### Integration
- ✅ One Operations → LMS action that normally calls the LMS (it uses `http://127.0.0.1:5000`). Only after the
  production deploy, because of the backend's new 127.0.0.1 binding.

## 4. Deployment steps (only after approval, in a quiet period)

Pick a time away from 03:00–03:30 IST (security updates) and away from learner peaks, for example 22:00–23:00 IST.
Expected unavailability: the API about 5 s, pages about 5 s, plus a short window during `next build` when the old
server may fail to load some new assets (as in earlier deploys).

**On the development machine** (needs your go-ahead to push):

```bash
git push origin perf/phase-2-upload-completion:main   # fast-forward only; refused if main has moved
```

**On the server:**

```bash
set -e
STAMP=$(date -u +%Y%m%d-%H%M%S); B=~/backups/lms-deploy-$STAMP; mkdir -p $B
cd ~/apps/Derivion-lms
git rev-parse HEAD > $B/rollback-commit.txt            # fe775f9...
cp -a frontend/.next $B/frontend-next-prev             # 150 MB, instant rollback without a rebuild
cp -p backend/.env $B/backend.env.bak; cp -p frontend/.env.production $B/frontend.env.production.bak; chmod 600 $B/*.bak
git pull --ff-only origin main && git log --oneline -1  # expect the docs commit on top of ce6ef14
(cd frontend && npm run build)
sudo install -D -m 644 deploy/systemd/derivion-lms-backend.service.d/listen-localhost.conf \
     /etc/systemd/system/derivion-lms-backend.service.d/listen-localhost.conf
sudo systemctl daemon-reload                           # note: can trigger apt-daily's package-list refresh (harmless)
sudo systemctl restart derivion-lms-backend derivion-lms-worker derivion-lms-frontend
```

**Verify:**

```bash
sleep 8; systemctl is-active derivion-lms-backend derivion-lms-worker derivion-lms-frontend
ss -ltn | grep -E ':(3000|5000) '                      # both 127.0.0.1 only
curl -s http://127.0.0.1:5000/api/health; echo
curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health
sudo journalctl -u derivion-lms-backend -u derivion-lms-worker -u derivion-lms-frontend --since -5min -p warning --no-pager
```

Then the ✅ items from section 3 that can be done in a few minutes: login, dashboard, play a video, a small upload,
and one Operations → LMS action.

## 5. Rollback (about 2 minutes; no database changes to undo)

```bash
B=~/backups/lms-deploy-<STAMP>
cd ~/apps/Derivion-lms
git reset --hard "$(cat $B/rollback-commit.txt)"       # back to fe775f9
rm -rf frontend/.next && cp -a $B/frontend-next-prev frontend/.next
sudo rm -f /etc/systemd/system/derivion-lms-backend.service.d/listen-localhost.conf && sudo systemctl daemon-reload
sudo systemctl restart derivion-lms-backend derivion-lms-worker derivion-lms-frontend
curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health
```

Data written by the new code is compatible with the old code: video durations are ordinary values, and uploads are
stored the same way. To keep GitHub in step after a rollback, revert the commits on main (not a force-push).

The infrastructure changes applied on 3 Dec are rolled back separately (section 6).

## 6. Infrastructure changes applied on 3 Dec (each reversible on its own)

| Change | Backup | Rollback |
|---|---|---|
| nginx LMS site: HTTP/2, keep-alive, gzip types | `/etc/nginx/sites-available/derivion-lms.bak-20261203-094924` and `~/backups/nginx-20261203-094924/` | `sudo cp -p /etc/nginx/sites-available/derivion-lms.bak-20261203-094924 /etc/nginx/sites-available/derivion-lms && sudo nginx -t && sudo systemctl reload nginx` |
| Frontend on 127.0.0.1:3000 (drop-in `listen-localhost.conf`) | `~/backups/systemd-frontend-20261203-095135/` | `sudo rm /etc/systemd/system/derivion-lms-frontend.service.d/listen-localhost.conf && sudo systemctl daemon-reload && sudo systemctl restart derivion-lms-frontend` |
| Security updates at 03:00–03:30 IST (drop-in `quiet-hours.conf`) | `~/backups/apt-timers-20261203-095325/` | `sudo rm /etc/systemd/system/apt-daily-upgrade.timer.d/quiet-hours.conf && sudo systemctl daemon-reload` |
