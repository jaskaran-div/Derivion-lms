# Performance project — Phase 1 report (3 Dec 2026)

Scope approved on 3 Dec: the free frontend/backend improvements (loading, error and busy states, route transition
feedback, video duration captured at upload), the faststart fix for the seven existing videos, and a read-only
server inspection script. **Nothing has been deployed.** No server, nginx, DNS or AWS configuration was changed, and no
paid resource was created. The only production changes are the video files in S3 (section 3), done with verified
backups as agreed, and the stored durations of the same seven lessons (section 6), approved on 3 Dec.

## 1. What changed for users

| Area | Before | After |
|---|---|---|
| First load of any signed-in page | blank white page until JavaScript arrived (`AppLayout` returned `null`) | Derivion logo + spinner in the prerendered HTML, fading in after 150 ms so fast loads don't flash it |
| Moving between pages | no feedback until the next page appeared | thin brand-coloured progress bar at the top (starts 120 ms after a click, so instant navigations never show it) |
| Dynamic pages (course page, admin course builder, user/school/quiz/support detail, forum thread, assessment, certificate check) | old page stayed on screen while the next was fetched (≈ 1.2 s from India) | switch immediately to the same sidebar/header with a skeleton (`loading.tsx`), then the page |
| API failure on learner dashboard, My Courses, catalogue | shown as "No courses yet" / "No courses found" | "Couldn't load …" with a **Try again** button (spinner while retrying) |
| API failure on admin/teacher dashboards, admin courses, admin users | zeros, or "Create your first course" | same error state with Try again |
| Admin course builder load failure | blank page; ⏳ emoji while loading | error state with Try again; skeleton while loading |
| Async buttons (≈ 35 actions: add/delete/publish sections and lessons, rename, uploads, course publish, deletes on categories/quizzes/users/schools/sheets/mentor sessions/students, user activation, school class assignments, sheet downloads, refunds, mark-all-read) | no feedback; a double click could send two requests (e.g. two identical sections) | spinner over the label, button disabled while working, **exact same size**, repeat clicks ignored even within one frame; restored on success or failure |
| Catalogue search | one request **per keystroke** ("python" = 6 requests + 1 on Enter); no sign the list was updating | one request after a 350 ms pause (or on Enter); spinner in the search box and dimmed grid while filters/pages load; late responses from older queries ignored |
| Admin search (users, courses, schools, emails) | one request per keystroke | one request per pause in typing (audit logs already did this) |
| Header notifications + sidebar "new" dots | re-fetched on **every** page navigation (indicators = 10 DB queries) | reused for 15 s across page changes; background refresh unchanged (45 s); always refreshed after a change |
| Video duration | saved only when an admin/teacher later played the lesson; all 7 lessons had none, course totals showed 0 | read from the file in the admin's browser during upload and saved with it; replacing a video no longer keeps the old length |
| Existing 7 videos | index (`moov`) at the end of each file | index at the front: playback starts sooner (section 3) |

Nothing was redesigned: the new pieces reuse the existing `.btn`, `.skeleton`, `.empty-state` styles, brand colours and
logo. Payments, enrolment, authentication and access rules were not touched.

## 2. Files

New:
`frontend/src/components/ui/{Spinner,LoadingButton,ErrorState,PageLoader,PageSkeleton}.tsx`,
`frontend/src/components/layout/{RouteProgress,RouteLoading}.tsx`,
`frontend/src/lib/{useBusy,useDebouncedValue,sharedFetch,videoMeta}.ts`,
`loading.tsx` in the 10 dynamic routes, `backend/tests/upload-duration.test.js`, `deploy/inspect-server.sh` (with
`docs/SERVER-INSPECTION.md` on how to run it), `.gitattributes` (keeps `.sh` files LF so the script runs on the server).

Changed: `app/layout.tsx` (progress bar), `globals.css` (loading styles appended), `AppLayout.tsx` (loader instead of a
blank page; `passive` mode for loading screens, which skips redirects and page-view logging so the audit log gets no
duplicate entries), `Header.tsx`, `useNavIndicators.ts`, `lib/api.ts` (duration sent with uploads), the pages and
components listed in section 1, `backend/src/controllers/contentController.js` (duration validated: whole seconds,
1 s–24 h; anything else ignored).

## 3. Faststart of the existing videos

Procedure (as agreed: backups first, one video tested, then the rest):

1. **Backups:** all 7 originals copied inside S3 to `backups/2026-12-03-pre-faststart/courses/videos/…` and verified
   (byte size, content type, identical bytes in sampled 1 MB ranges at start, middle and end). Bucket versioning has
   never been enabled, so these copies are the only way back. Storage ≈ 1.9 GB ≈ $0.05/month. The `backups/` prefix is
   not reachable through the app's media route.
2. **Remux, not re-encode:** `ffmpeg -map 0 -c copy -movflags +faststart`. Before each upload the script compared
   every stream's codec, profile, resolution, frame rate, audio format and **exact packet count** before and after;
   any difference stops the upload. File sizes changed by a few hundred KB (container padding only).
3. Upload to the same S3 key with the same content type, so nothing in the database or the app changed.

Measured on the first video (9 min, 1080p) from the dev machine in India, in headless Chrome with a `<video>` element
(the same element the LMS player uses), through the app's own signed URLs. Times include the network round trips to S3
Sydney; each measured 2–3 times:

| | Original | Faststart |
|---|---|---|
| Start, fresh connection to S3 (first lesson opened) | 3.4–3.5 s | 2.5–2.8 s |
| Start, warm connection (next lesson) | 2.4–2.6 s | 0.7–0.9 s |
| ffmpeg time to first decoded frame | 6.6 s | 3.2 s |
| Seek to middle / near end | 2–3 s, occasional 15–17 s outliers | 2–4 s, outliers of the same kind |
| Duration, resolution, playback errors | 541 s, 1920×1080, none | identical, none |

The seek outliers appeared for whichever file played second in a session (the previous file's download still
competing for the connection), for both versions, so they are a test artefact, not a regression. The saving is
0.8–1.7 s per start; the audit's ≈ 2.5 s estimate was too high. The remaining start time is network distance and the
1080p bitrate, which HLS (phase 4) addresses.

Results for all seven videos are in section 6.

## 4. Verification

- Backend: `npm test` **66/66 pass** (62 existing + 4 new for the duration rules).
- Frontend: `tsc` clean; ESLint 17 warnings, all pre-existing and unchanged (CI limit 25); `next build` passes and all
  43 static pages still prerender (the loader is in their HTML).
- Browser checks (headless Chrome against the production build served locally, no backend running so every API call
  failed, as in an outage):
  - with JavaScript blocked, the first paint is the logo + spinner, not a blank page;
  - signed out → redirected to `/login`;
  - learner dashboard, My Courses, catalogue, admin dashboard, admin courses, admin course builder all show
    "Couldn't load …" with Try again (screenshots checked);
  - with requests held for 1.5 s then failed: skeleton during load; Try again turns busy, disabled, same width and
    height, three rapid clicks absorbed, and returns to normal after the failure;
  - progress bar starts, trickles, completes and fades;
  - no JavaScript errors in the console.
- **Not tested:** the signed-in flows against a real API (the only database reachable from here is production, so a
  local backend was not started), and clicks through every converted button. Please click through the course builder
  (add/rename/delete section and lesson, upload a short video and check its duration appears) once this is deployed.

## 5. Rollback

Code: everything is in one commit on branch `perf/phase-1-loading-and-video` (not pushed or deployed). To undo after
deploying: `git revert <commit>`, rebuild the frontend, restart the services. No migration is involved.

Durations: set the seven lessons back to NULL and recalculate the two course totals (IDs in section 6). Not
recommended: the values are the real lengths, and the old state showed 0 min.

Videos: copy each backup back over the live key (server-side, seconds each):

```bash
for k in $(aws s3 ls s3://<bucket>/backups/2026-12-03-pre-faststart/courses/videos/ | awk '{print $4}'); do
  aws s3 cp "s3://<bucket>/backups/2026-12-03-pre-faststart/courses/videos/$k" "s3://<bucket>/courses/videos/$k" --content-type video/mp4 --metadata-directive REPLACE
done
```

Delete the `backups/2026-12-03-pre-faststart/` prefix once you are satisfied with playback (it costs ≈ $0.05/month).

## 6. Results and remaining issues

### All seven videos after faststart

Every live object now begins `ftyp > moov > free > mdat`. Each one passed the identical-streams and packet-count check
before upload. Every one plays in Chrome through the app's signed URL: 1920×1080, the durations match the originals,
and there are no errors.

| Video | Length | Start (one session, played in order) | Seek middle / near end |
|---|---|---|---|
| 20cb518e | 9:01 | 3.3 s (first, so it also opened the connection) | 1.8 s / 3.0 s |
| 3522fa78 | 7:10 | 0.7 s | 15.6 s* / 3.6 s |
| bd8caa01 | 8:05 | 0.5 s | 6.7 s* / 3.5 s |
| 359438e7 | 7:41 | 0.5 s | 1.8 s / 2.4 s |
| 0e953f26 | 7:53 | 1.6 s | 1.0 s / 2.7 s |
| acf19ce7 | 23:23 | 2.0 s | 0.7 s / 2.1 s |
| 4f265f3f | 30:08 | 1.4 s | 1.8 s / 2.6 s |

\* The same connection-contention artefact seen with the originals (section 3).

Transfer used: ≈ 1.9 GB downloaded from S3 (≈ $0.21 egress) and the same uploaded (free).

### Remaining issues (not fixed in this phase)

1. ~~The 7 existing lessons have no stored duration.~~ **Done 3 Dec, with your approval.** One transaction: the seven
   rows were updated only where `duration IS NULL`, and the row counts were checked before it committed. Exactly 7
   lessons and 2 courses changed:

   | Lesson ID | Seconds |
   |---|---|
   | 4e6923b6-6c1a-4c36-943d-b3b1af1eb63e | 461 |
   | ec733ab0-6be6-4e5d-af71-32a25ae11438 | 473 |
   | 46ced026-6b5b-4673-aac3-ae64d974baca | 485 |
   | 6d7f230d-9d0f-4df5-aadc-75540039f859 | 541 |
   | 50b06149-f834-45a8-8aa6-e8d77a9b9f03 | 430 |
   | d5ff7022-109b-4346-85fe-1b6e2517b5eb | 1808 |
   | 94cf220e-7cb3-4299-b353-2b9dd1647928 | 1403 |

   Course totals: Financial Acumen (f935b502…) 2390 s ≈ 40 min, 6 lessons; ISFT Award (6ec63a4f…) 3211 s ≈ 54 min,
   2 lessons. The catalogue cache refreshes within 2 minutes.
2. **Upload fallback can load the server.** If the final step of a direct-to-S3 upload fails, the client re-uploads
   the whole file *through the API server*, which buffers it in memory (up to 2 GB). Proposed for the PM2 phase: retry
   the completion step instead, and lower the in-memory limit.
3. **Progress bar on programmatic navigation.** The bar starts on link clicks and browser back/forward. Navigations
   triggered from code after an action (`router.push`, 26 places) don't start it. Those actions already show a
   busy button.
4. **Server facts still unknown** (CPU, RAM, nginx, services). `deploy/inspect-server.sh` is ready to run (see
   `docs/SERVER-INSPECTION.md`); the nginx/PM2 phase depends on its output. Note: production runs nginx 1.24, which enables HTTP/2 with
   `listen 443 ssl http2;`. The newer `http2 on;` directive needs 1.25.1 or later.
5. Start time is still mostly network distance to Sydney and the 1080p bitrate. HLS + CloudFront (phase 4, pending
   your cost approval) and co-location remain the larger levers.
