# Phase 2: plan, findings and prepared changes (3 Dec 2026)

**Status (3 Dec, 09:49–09:54 UTC):**

- **Applied with your approval:** the nginx change (section 1), the frontend 127.0.0.1 binding (section 2), and
  security updates moved to 03:00 IST (section 4). Results and rollbacks are in `docs/DEPLOY-PHASE-1-2.md`, section 6.
- **Not applied:** the backend 127.0.0.1 binding, which waits for the code deploy.
- **Not deployed:** the application code; see `docs/DEPLOY-PHASE-1-2.md`.
- PM2 clustering is deferred, and the Operations app's PM2 processes are untouched.

## 0. Production state

| | |
|---|---|
| Live commit | `fe775f9` (27 Nov, performance audit), frontend built 27 Nov 07:08 UTC. Phase 1 (`adaafc0`) and Phase 2 are **not** deployed |
| Host | t3.small: 2 vCPU (burstable), 1.9 GB RAM (1.15 GB available), 2 GB swap (unused), disk 27 % used |
| Load | CPU about 99 % idle; 0 errors in 24 h; 0 nginx 5xx |
| Runs on the same host | Operations API and worker (PM2, 127.0.0.1:5001), PostgreSQL 16 (127.0.0.1:5432), Redis (127.0.0.1:6379) |

## 1. nginx: current versus proposed (prepared, not applied)

**Files:**

- `/etc/nginx/sites-available/derivion-lms`, enabled by a symlink in `sites-enabled/`. This is the **only file that changes.**
- Not changed: `/etc/nginx/nginx.conf` (shared) and `/etc/nginx/conf.d/operations.derivion.in.conf` (Operations).
- The proposed file is in the repo at `deploy/nginx/derivion-lms.conf`.

**Changes:**

| | Current | Proposed |
|---|---|---|
| Protocol | HTTP/1.1 only | HTTP/2: `listen 443 ssl http2;` (1.24 syntax; `http2 on;` needs 1.25.1+) |
| Connections to the apps | a new TCP connection per request | `upstream` blocks with `keepalive 16`; `Connection ""` for the API |
| Frontend `Connection` header | `"upgrade"` on every request, which also prevents connection reuse | `upgrade` only when the browser requests a WebSocket (`map $http_upgrade`) |
| Compression | `gzip on` for HTML only (`gzip_types` is commented out in nginx.conf) | `gzip_types` for CSS/JS/JSON/SVG/XML in the LMS server block only, as a fallback |
| Unchanged | routing (`/api` → :5000, `/` → :3000), all `proxy_set_header` lines, `client_max_body_size 50m`, default 60 s proxy timeouts, request buffering, TLS settings, certificates, HTTP→HTTPS redirect |

**Exact diff (live file → proposed):**

```diff
+upstream lms_backend {
+    server 127.0.0.1:5000;
+    keepalive 16;
+    keepalive_timeout 50s;  # shorter than the API's own keep-alive (61 s, server.js)
+}
+upstream lms_frontend {
+    server 127.0.0.1:3000;
+    keepalive 16;
+    keepalive_timeout 4s;   # shorter than Next.js's default 5 s keep-alive
+}
+map $http_upgrade $lms_connection_upgrade {
+    default upgrade;
+    ''      '';
+}
 server {
     server_name lms.derivion.in;
     client_max_body_size 50m;
+    gzip_vary on;
+    gzip_proxied any;
+    gzip_comp_level 5;
+    gzip_min_length 1024;
+    gzip_types text/css text/javascript application/javascript application/json application/manifest+json
+               image/svg+xml text/plain text/xml application/xml;
     location /api {
-        proxy_pass http://127.0.0.1:5000;
+        proxy_pass http://lms_backend;
         proxy_http_version 1.1;
+        proxy_set_header Connection "";
         ...headers unchanged...
     }
     location / {
-        proxy_pass http://127.0.0.1:3000;
+        proxy_pass http://lms_frontend;
         ...headers unchanged...
-        proxy_set_header Connection "upgrade";
+        proxy_set_header Connection $lms_connection_upgrade;
     }
-    listen [::]:443 ssl ipv6only=on; # managed by Certbot
-    listen 443 ssl; # managed by Certbot
+    listen [::]:443 ssl http2 ipv6only=on; # managed by Certbot
+    listen 443 ssl http2; # managed by Certbot
```

(Explanatory comments in the real file are omitted here.)

**Validated without applying:**

- On the server, `/etc/nginx` was copied to a temporary folder, the proposed file swapped in, and `nginx -t` run against the copy: *syntax is ok, test is successful*, with no warnings.
- The temporary copy was then deleted. The live files' SHA-256 hashes were unchanged before and after.
- nginx is built with `--with-http_v2_module`.

**Compatibility:**

- **Operations gets HTTP/2 too.** HTTP/2 is a property of the shared `:443` socket, so `operations.derivion.in` will also be
  offered HTTP/2. Operations is a static app plus an API proxy, which works with HTTP/2; its config is not edited.
  Browsers that don't support HTTP/2 keep using HTTP/1.1.
- **Keep-alive timing.** nginx must never reuse a connection the app has just closed; that would give a rare 502 on
  POST requests. The timeouts are set below each app's own: the API keeps connections for 61 s (in `server.js`),
  Next.js for 5 s.
- **WebSockets.** The LMS uses none (checked: no socket.io, WebSocket or EventSource). The upgrade path still works for
  HTTP/1.1. nginx 1.24 can't carry WebSockets over HTTP/2; browsers then open a separate HTTP/1.1 connection.
- **Certbot.** Certificate renewal reads `/etc/letsencrypt/renewal/*.conf`, not this file. The `# managed by Certbot` lines
  are kept as they are.
- **Uploads.** The 50 MB request limit is unchanged; videos go directly to S3 and never pass through nginx.

**Expected benefit, honestly sized:**

- **HTTP/2.** From India, a new connection costs about 0.84 s (measured: TCP 0.41 s + TLS 0.43 s). The login page loads
  12 JS/CSS files plus API calls.
  - HTTP/1.1 opens up to 6 connections and queues the rest. HTTP/2 sends everything over one connection.
  - Expected saving on a first visit: **about 0.3–0.8 s**. Small on repeat visits, because static files are cached for
    a year (`immutable`).
- **Upstream keep-alive.** Saves a local TCP handshake per request, under 1 ms on loopback, and some connection churn. A
  hygiene improvement, not a visible speed-up.
- **gzip_types.** **About 0 for the LMS.** Measured: Next.js already gzips HTML, JS and CSS, and the API already sends
  Brotli. It's a safety net only.
  - Separately, the Operations site's main JS (391 KB) is sent **uncompressed**. Adding `gzip_types` to its server
    block would cut it to about 120 KB, but that means editing the Operations config. It is not proposed here; tell me
    if you want it.

### Apply (only after approval; reload is graceful, no dropped connections)

From the repository root (Git Bash):

```bash
scp -i /c/Users/dell/Downloads/isft-lms-key.pem deploy/nginx/derivion-lms.conf ubuntu@3.25.147.4:/tmp/derivion-lms.proposed
```

Then on the server:

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
sudo cp -p /etc/nginx/sites-available/derivion-lms /etc/nginx/sites-available/derivion-lms.bak-$STAMP   # not in sites-enabled, so never loaded
sudo install -m 644 -o root -g root /tmp/derivion-lms.proposed /etc/nginx/sites-available/derivion-lms
sudo nginx -t && sudo systemctl reload nginx \
  || { sudo cp -p /etc/nginx/sites-available/derivion-lms.bak-$STAMP /etc/nginx/sites-available/derivion-lms; sudo nginx -t; echo "RESTORED"; }
```

### Verify

```bash
curl -sI --http2 https://lms.derivion.in/login | head -1           # HTTP/2 200
curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health   # 200
curl -sI --http2 https://operations.derivion.in/ | head -1          # HTTP/2 200
sudo tail -n 50 /var/log/nginx/error.log; sudo awk '$9 ~ /^5/' /var/log/nginx/access.log | tail
```

Then log in, open a course, play a video, and upload a short video in the course builder.

### Rollback (seconds)

```bash
sudo cp -p /etc/nginx/sites-available/derivion-lms.bak-<STAMP> /etc/nginx/sites-available/derivion-lms
sudo nginx -t && sudo systemctl reload nginx
```

## 2. Port security: bind 3000 and 5000 to 127.0.0.1 (prepared, not applied)

**What listens today:**

| Port | Process | Started by | Bound to | Why |
|---|---|---|---|---|
| 3000 | `next-server` (Next.js 16.3.8) | systemd `derivion-lms-frontend` → `/usr/bin/npm start` → `sh -c "next start -H 0.0.0.0"`, `PORT=3000` from the unit | `0.0.0.0` | `-H 0.0.0.0` in `frontend/package.json` |
| 5000 | `node server.js` | systemd `derivion-lms-backend`, `EnvironmentFile=backend/.env`, `PORT=5000` | `*` (all IPv4 and IPv6) | `app.listen(PORT)` with no host |
| 5001, 5432, 6379 | Operations API, PostgreSQL, Redis | | `127.0.0.1` | already correct |

**Who connects to them:**

- **nginx:** `127.0.0.1:3000` and `127.0.0.1:5000`.
- **The Operations app:** `LMS_API_URL=http://127.0.0.1:5000/...`.
- **Nothing else on the host.** No crontab, systemd unit or other nginx file references these ports.
- **The frontend's server-side calls** go to `https://lms.derivion.in` (`NEXT_PUBLIC_API_URL` in `frontend/.env.production`),
  so they pass through nginx.

All of these use the IPv4 loopback address, so binding to `127.0.0.1` keeps every one of them working.

**Exposure today:** none from the internet. The security group blocks both ports; I tried them from outside and both
timed out. The change is defence in depth: if the security group is ever opened by mistake, the apps still can't be
reached directly, bypassing nginx.

**Prepared changes:**

- **Backend.** `server.js` gets an opt-in `LISTEN_HOST` setting (committed). Unset means all interfaces, exactly as now,
  for local development. Production sets it through a systemd drop-in, so `.env` is not edited:
  `deploy/systemd/derivion-lms-backend.service.d/listen-localhost.conf` → `Environment=LISTEN_HOST=127.0.0.1`.
  **Needs the new `server.js` to be deployed first.** With the old code the setting is ignored, which is harmless.
- **Frontend.** No code change. A drop-in replaces `npm start` with the same Next.js binary:
  `ExecStart=/home/ubuntu/apps/Derivion-lms/frontend/node_modules/.bin/next start -H 127.0.0.1`. The port still comes
  from the unit. As a side benefit, it removes the `npm` and `sh` wrapper processes: the `npm start` process alone
  uses 67 MB of RSS, and stop signals now reach Next.js directly. Checked on the server: the binary exists and reports
  Next.js v16.3.8.

**Apply (after approval; each restart means about 5–10 s of unavailability, so do it at a quiet time):**

```bash
scp -i /c/Users/dell/Downloads/isft-lms-key.pem deploy/systemd/derivion-lms-frontend.service.d/listen-localhost.conf ubuntu@3.25.147.4:/tmp/frontend-listen.conf
scp -i /c/Users/dell/Downloads/isft-lms-key.pem deploy/systemd/derivion-lms-backend.service.d/listen-localhost.conf  ubuntu@3.25.147.4:/tmp/backend-listen.conf
# on the server: frontend (independent of any deploy)
sudo install -D -m 644 /tmp/frontend-listen.conf /etc/systemd/system/derivion-lms-frontend.service.d/listen-localhost.conf
sudo systemctl daemon-reload && sudo systemctl restart derivion-lms-frontend
ss -ltn | grep ':3000 '                       # expect 127.0.0.1:3000
curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/login     # 200
# backend (only once a server.js with LISTEN_HOST is deployed)
sudo install -D -m 644 /tmp/backend-listen.conf /etc/systemd/system/derivion-lms-backend.service.d/listen-localhost.conf
sudo systemctl daemon-reload && sudo systemctl restart derivion-lms-backend
ss -ltn | grep ':5000 '                       # expect 127.0.0.1:5000
curl -s http://127.0.0.1:5000/api/health; curl -s -o /dev/null -w '%{http_code}\n' https://lms.derivion.in/api/health
```

Then trigger one Operations → LMS action to confirm the integration still works.

**Rollback:**

```bash
sudo rm /etc/systemd/system/derivion-lms-frontend.service.d/listen-localhost.conf   # and/or the backend one
sudo systemctl daemon-reload && sudo systemctl restart derivion-lms-frontend         # and/or derivion-lms-backend
```

## 3. PM2 clustering: deferred

Nothing changes. The LMS keeps its three systemd services, and the Operations PM2 processes are not touched. Clustering
is worth revisiting if CPU, response times or traffic show a need. Before doing it:

- move the cleanup scheduler and the bucket CORS setup out of the API process;
- lower the database connections per process: production allows 15 per process today.

## 4. The 12:18 IST restart: findings

**What the logs establish (journal, dpkg, apt history, unattended-upgrades, nginx and Redis logs):**

1. **06:47:53 UTC (12:17 IST):** systemd started `apt-daily-upgrade.service`. This is Ubuntu's daily automatic
   security-update timer, set to run at 06:00 UTC plus a random delay of up to 60 min.
2. **06:48:04–06:48:37:** `unattended-upgrade` installed 18 security and bug-fix updates:
   - util-linux family, libsqlite3;
   - **libssl3t64/openssl 3.0.13-0ubuntu3.16 → 3.18** at 06:48:19;
   - libnghttp2, rsyslog, libgpgme.
3. **06:48:21**, two seconds after the OpenSSL update, systemd was re-executed at the request of a process inside
   `apt-daily-upgrade.service`. It then stopped and restarted together, within the same second:
   - LMS backend, LMS worker, nginx;
   - PostgreSQL 16, Redis, ssh;
   - then rsyslog and udisks2.
4. **06:48:24:** backend and worker back up. **06:48:28:** API listening, Redis connected, S3 CORS configured.

**Restarted, by unit:**

| Restarted | Not restarted |
|---|---|
| backend, worker, nginx, Redis, PostgreSQL, ssh, rsyslog (restarted together, in one batch) | LMS frontend (up since 27 Nov), Operations API and worker (PM2) |

**Conclusion: an automated restart after a security update, not a manual action and not a failure.**

- No `sudo` commands were logged in the window.
- The backend log shows a clean `SIGTERM received, shutting down` (systemd stopping it, not a crash).
- Redis logged `User requested shutdown` (systemd stop).
- No kernel out-of-memory messages.
- 0 error- or warning-level lines from any LMS unit, nginx, Redis or PostgreSQL between 06:40 and 06:55.
- No nginx error-log entries in the window.

**Impact:** nothing measurable. The access log has no requests at all between 06:47:22 and the restart, and no 5xx.

**Uncertain:**

- **Which program issued the restarts.** No journal line names it. The pattern matches `needrestart`, which is
  installed (3.6) and restarts services still using a replaced library such as OpenSSL. Everything that restarted
  uses OpenSSL.
- **Why the frontend and the PM2 processes were left alone.** needrestart may only restart services it can map
  directly, and the frontend's main process is `npm`, not node. I haven't confirmed this.

**Recommendation (prepared, not applied):** this will recur whenever OpenSSL or a similar library is patched, at
11:30–12:30 IST, which is learner daytime. Keep automatic security updates, but move them to 03:00–03:30 IST:
`deploy/systemd/apt-daily-upgrade.timer.d/quiet-hours.conf`. Its schedule (`*-*-* 21:30 UTC` + up to 30 min) is
validated with `systemd-analyze` on the server.

```bash
sudo install -D -m 644 /tmp/quiet-hours.conf /etc/systemd/system/apt-daily-upgrade.timer.d/quiet-hours.conf
sudo systemctl daemon-reload && systemctl list-timers apt-daily-upgrade.timer --no-pager   # next run 21:30-22:00 UTC
# rollback: sudo rm /etc/systemd/system/apt-daily-upgrade.timer.d/quiet-hours.conf && sudo systemctl daemon-reload
```

## 5. Upload completion fix (committed on `perf/phase-2-upload-completion`, tested locally, not deployed)

**Before:** if any part upload or the final "complete" call of a direct-to-S3 upload failed, the browser aborted the
upload and **re-sent the whole file through Express**, which buffers it in memory. nginx rejects request bodies over
50 MB, so for real videos this ended in a failure after the admin had waited for the whole upload. An S3 hiccup at
the start did the same.

**Now:**

- **Parts:** each part is retried on network errors and S3 5xx/429, up to 4 attempts. An expired part link (403)
  is reported, not retried.
- **Completion request:**
  - retried on network errors, timeouts and 5xx, up to 5 attempts (waits of 2/4/8/16 s);
  - each attempt has a 2-minute timeout (previously none, so it could hang forever);
  - progress stays at 98 % while it retries.
- **Server, idempotent completion:**
  - a request for an upload that is already saved answers the same as before without calling S3;
  - if S3 no longer knows the upload id, the object is checked (with the expected size) and accepted;
  - otherwise **409** "upload the file again"; parts S3 rejects get **400** (not retried);
  - concurrent duplicate requests never delete the new file.
- **Hardening:** a completion may only name a key in the lesson's own upload folder. Previously any key was
  accepted.
- **No fallback through the API.** The proxy path remains only when the server has no S3 configured (local
  development). An S3 failure at start now answers 503.
- **Course preview videos** behave the same way.

**Tests:**

- Backend: **78/78 pass**, 12 of them new. They cover: failed completion; retry success; lost answer (S3 completed, the
  retry gets NoSuchUpload); repeated and concurrent requests; expired upload; wrong size; rejected parts; foreign
  keys; S3 failure at start; preview retry and repeat.
- Frontend: **7/7 pass**, all new; run with `npm test`. They cover: completion retried then succeeds; giving up after
  the last retry; no retry on 409/404/400; part retried; part failing for good; expired part link; non-S3 setups.
- `tsc` is clean; ESLint shows the same 17 warnings as before (CI limit 25); `next build` passes (43 pages).
- **Real S3** (a 1 KB temporary object under `tmp/`, deleted afterwards):
  - S3 accepted a repeated completion of the same upload;
  - completing an aborted upload produced the expected 409, and no object was left behind.

## 6. Commits (nothing pushed or deployed)

| Branch | Commit | Content |
|---|---|---|
| `perf/phase-1-loading-and-video` | `adaafc0`, `10ab7dc` | Phase 1 (from earlier) |
| same | `b614ecd` | inspection script: listening-ports fix |
| `perf/phase-2-upload-completion` (on top of Phase 1, because `api.ts` builds on Phase 1's duration upload) | `6d20ed5` | upload completion fix + tests |
| same | (next commit) | `LISTEN_HOST` in `server.js`, the prepared nginx and systemd files, this plan, the cost breakdown |
