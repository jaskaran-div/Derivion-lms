# MediaConvert and CloudFront: cost breakdown for approval (3 Dec 2026)

**Nothing has been provisioned, and no DNS has been changed.** Prices come from AWS's public price list files, downloaded
today. MediaConvert Sydney was published 11 Sep 2026; CloudFront, S3 Sydney and data transfer are the current versions.
All prices are in USD and exclude tax (Indian GST applies to AWS invoices).

## 1. Inputs from our own data

| Fact | Value | Source |
|---|---|---|
| Video library | 7 lessons, 93.35 min (5,601 s), 1.87 GB, 1080p H.264, **30 fps**, AAC stereo | database + ffprobe |
| Average bitrate today | 2.66 Mbps, so **1.12 GB per hour watched** (1080p MP4, straight from S3 Sydney) | file sizes ÷ durations |
| Uploaded in November | 93 min | contents table |
| Current viewing | 2 enrolments; **no video watch time recorded yet** | `content_progress` |

The service is effectively pre-launch, so the scenarios below are projections, not extrapolations from traffic.

## 2. Unit prices (from the AWS price list)

**MediaConvert, Sydney, on demand.** A normalised-minute rate × a ratio gives the price per output minute:

| Output (H.264, ≤ 30 fps) | Basic tier | Professional tier |
|---|---|---|
| HD (720p and above), single pass | **$0.0170 / min** | $0.0272 / min |
| SD (below 720p), single pass | **$0.0085 / min** | $0.0136 / min |
| HD, multi-pass HQ | n/a | $0.0476 / min |
| Audio-only output (only if audio is a separate rendition) | $0.0034 / min | $0.0057 / min |

Above 30 fps, prices are about 25 % higher; ours are 30 fps. The job's settings decide the tier. A plain H.264 HLS ladder
with single-pass encoding is expected to bill as **Basic**. Professional appears only as an upper bound.

**CloudFront** (pay as you go, India edge):

| Item | Price |
|---|---|
| **Always free, every month, every account** | **1 TB data out + 10 M requests** (in AWS's own price list: "under CloudFront free tier") |
| Data out to viewers in India, first 10 TB | $0.109 / GB |
| HTTPS requests, India | $0.012 per 10,000 |
| S3 → CloudFront transfer | $0.00 |

**S3, Sydney:**

| Item | Price |
|---|---|
| Storage | $0.025 / GB-month |
| GET requests | $0.0044 per 10,000 |
| Internet egress, first 10 TB (what we pay today for video) | $0.114 / GB, after the account-wide 100 GB/month free allowance, which the website's own traffic also draws on |

**CloudFront flat-rate plans** (new since Nov 2025): Free $0 (1 M requests, 100 GB); **Pro $15/month (10 M requests,
50 TB)**. No overage charges. Sustained use above the allowance can lead AWS to reduce delivery performance. Signed URLs
are supported on all plans. AWS Free Tier accounts are **not eligible**. Each plan covers one distribution, and a WAF web
ACL must be attached.

## 3. One-time and recurring encoding cost

Proposed ladder, single pass with quality-based bitrate, audio muxed into each rendition (not billed separately):

| Rendition | Typical bitrate for lecture content | Price / source min |
|---|---|---|
| 720p (cap, as agreed) | ~1.8 Mbps | $0.0170 |
| 480p | ~1.0 Mbps | $0.0085 |
| 360p | ~0.6 Mbps | $0.0085 |
| **Total** | 3.4 Mbps stored | **$0.034 / source min = $2.04 / source hour** |

| | Basic (expected) | Professional (worst case) |
|---|---|---|
| **Existing library, once** (93.35 min) | **$3.17** | $5.08 (multi-pass HQ: $8.89) |
| New content at November's pace (~1.5 h/month) | ~$3.10 / month | ~$4.90 / month |
| New content at 5 h/month | ~$10.20 / month | ~$16.30 / month |
| Extra storage for the HLS files (1.53 GB per source hour) | library ≈ 2.4 GB = **$0.06 / month** | same |

Each video is encoded **once**, at upload. Re-encoding happens only if the ladder is changed on purpose.

A no-cost alternative for the existing library is FFmpeg on this development machine (never on the production server).
That is $0, but manual, and the ~3 GB of output would have to be uploaded. MediaConvert at about $2 per source hour is
cheaper than running and maintaining any transcoding instance for new uploads.

## 4. Delivery scenarios: monthly cost

**Bytes per hour watched:** MP4 today 1.12 GB. HLS ≈ 0.75 GB: mostly 720p, with lower renditions on weak connections. HLS
also buffers only ~30 s ahead, while browsers often read far ahead in a progressive MP4. **Requests:** ~620 per hour
watched with 6-second segments; MP4 needs only a handful.

| Scenario (hours watched / month) | ≈ learners × hours | **Today**: MP4 direct from S3 | **A**: MP4 via CloudFront (no transcoding) | **B**: HLS via CloudFront, pay as you go | **C**: HLS via CloudFront Pro flat plan |
|---|---|---|---|---|---|
| 50 h (pilot) | 10 × 5 | 56 GB → **$0–6** | **$0** | **$0** | $15 |
| 500 h | 100 × 5 | 560 GB → **$52–64** | **$0** | **$0** (375 GB, 0.3 M req) | $15 |
| 2,500 h | 500 × 5 | 2.8 TB → **$308–319** | **$194** | **$93** (1.9 TB, 1.6 M req) | $15 |
| 10,000 h | 2,000 × 5 | 11.2 TB → **$1,250–1,261** | **$1,086** | **$706** (7.5 TB, 6.2 M req) | **$15** (fits 50 TB / 10 M) |

Add to B and C: encoding from section 3 (≈ $3–10/month plus $3.17 once), and S3 GETs on cache misses (< $0.10).

Not included because they don't change: EC2, Supabase and existing S3 storage. Today's range is with and without the
100 GB free egress allowance.

## 5. Free-tier eligibility: what is confirmed and what you need to check

| Item | Status |
|---|---|
| CloudFront 1 TB + 10 M requests per month, pay as you go | **Confirmed.** It is in AWS's price list, permanent, and applies to every account. It is shared across all distributions in the account, so if the Operations app already uses CloudFront, its traffic counts too. |
| MediaConvert | **No free tier.** None in the price list or on AWS's pricing pages. Pay per output minute from the first minute. |
| S3 egress, 100 GB/month | Confirmed in the price list ("beyond the global free tier"), shared with all other AWS egress such as the EC2 site. |
| The account's own plan (legacy, Free plan with credits, or Paid) | **Not confirmed from here.** The app's AWS user (`isft-s3-app`) has S3 permissions only and was refused when asked for free-tier status, which is correct. |

How to check, about 1 minute, as the root user or an admin: **AWS console → Billing and Cost Management → Free Tier**. It shows
the account plan and creation date. With an admin CLI profile, `aws freetier get-account-plan-state` does the same.

- **Account created before 15 Jul 2025:** legacy free tier. The always-free offers above apply, and the flat-rate plans
  are available.
- **Account created after 15 Jul 2025, on the Free plan:** the $100–200 credits would cover MediaConvert entirely at our
  volume. Some services may be blocked, and the CloudFront flat-rate plans are unavailable until the account moves to
  the Paid plan.
- **On the Paid plan:** everything above applies as priced.

## 6. Recommendation

1. **CloudFront first (option A, then B).** Put a CloudFront distribution with Origin Access Control in front of the private
   bucket, on its default `*.cloudfront.net` address, so **no DNS change is needed**. The app already contains dormant
   CloudFront URL signing. **Cost: $0** until about 1 TB a month, roughly 900 hours watched as MP4 or 1,350 as HLS. It also
   cuts start time for learners in India: the edge is in India instead of S3 in Sydney.
2. **MediaConvert HLS behind the feature flag:** $3.17 once for the library, then about $2 per source hour uploaded. This
   brings adaptive quality for mobile and weak connections, 720p max, and about 33 % fewer bytes. MP4 stays as the
   fallback, and the originals stay in S3.
3. **Switch to the Pro flat plan ($15/month) only if** the pay-as-you-go bill would exceed $15, at about 1.16 TB a month
   or 1,550 HLS hours watched, and only if the account is eligible (section 5).

**Approval requested (expected cost at current volume: about $3–6 one-off, then about $0–4 a month):**

- one CloudFront distribution, pay as you go, on its default domain, with OAC and a signing key group;
- MediaConvert in Sydney on the Basic tier, on demand, with no reserved pricing;
- an IAM role for MediaConvert limited to the video prefixes;
- an AWS Budgets alert at, for example, $10 a month. The first two budgets are free.

No DNS change is part of this request.
