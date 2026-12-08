# INTERNet Capacity & All-Campus Scaling Plan

This document outlines how INTERNet scales from the **PSU Lingayen beta (~500 active trainees)** to **all 9 PSU campuses (~4,500–6,000 active trainees)** without architectural rewrites.

---

## 1. Current Architecture Readiness (Already Stateless & Shared)

Plan D eliminated the single-instance bottlenecks:
- **Stateless API**: Express API holds no required session or rate-limit state in process memory.
- **Shared Postgres sessions**: `sessions` table (migration `105`) validates every token across all replicas.
- **Shared Postgres rate limits**: `rate_counters` (`UNLOGGED` table, migration `104`) enforces login, API (600/min), and upload (60/h) limits consistently across replicas (verified by two-process test in `backend/test/ops.test.cjs`).
- **Peak-day concurrency guard**: `concurrency(50)` sheds excess load on `time-out`, journals, and reports with `503 + Retry-After: 5`; the PWA offline queue retries time-ins automatically with zero data loss.
- **Background jobs**: `pg-boss` (dedicated 4-connection pool) isolates heavy work (`imports.commit`, `forms.render_pdf`, `backups.restore_test`, `accounts.send_otp`, template purges/notifications) from HTTP request latency.
- **Static assets on CDN**: React PWA is served from Vercel's global edge CDN; only `/api/*` hits Railway.
- **Reference-data TTL cache**: 60-second in-process cache (`backend/src/ops/refCache.ts`) absorbs repeated reads of settings, campuses, colleges, programs, and release notes.

---

## 2. Resource Sizing & Storage Projections

| Tier | Active Trainees | Peak Clock-in Burst (07:55–08:05) | Monthly Photo Storage (w/ 640px WebP ~50 KB) | Postgres DB Size (1 term) |
|---|---|---|---|---|
| **Lingayen Beta** | 500 | ~200–350 req/min | ~0.5–1.0 GB/mo (or 2–4 GB uncompressed) | ~150–300 MB |
| **3 Campuses** | 1,800 | ~700–1,000 req/min | ~2–3.5 GB/mo | ~0.8–1.2 GB |
| **All 9 PSU Campuses** | 5,000 | ~2,000–3,000 req/min | ~5–10 GB/mo | ~2.5–4.0 GB |

### Critical Storage Action Before Beta
- Current Railway volumes (`internet_updated-volume` and `postgres-volume`) are **500 MB** each.
- Before onboarding 500 trainees:
  1. Move uploads to **Cloudflare R2** (10 GB free tier, zero egress fees).
  2. Set `PHOTO_RETENTION_DAYS=90` on production so nightly `photoPurge` bounds storage.
  3. Expand `postgres-volume` to at least **5 GB** for beta (20 GB for all-campus).

---

## 3. Scaling Triggers & Step-Up Path

| Trigger (Observed via `/admin/errors`, Railway metrics, or k6 load test) | Action |
|---|---|
| API CPU > 70% sustained or p95 latency > 500 ms during 08:00 clock-in | Add a **second Railway API replica** behind Railway's load balancer (zero code changes; sessions & rate limits are already shared in Postgres). |
| Postgres connections approaching pool cap (`20 × replicas`) | Enable PgBouncer / Railway connection pooling in transaction mode, or tune `PG_POOL_MAX` per replica. |
| Coordinator/Director analytics & CSV exports slow down clock-ins | Provision a **Postgres read replica** and route read-only reporting queries (`analytics`, `kpis`, `audit` exports) to `DATABASE_READ_URL`. |
| Gotenberg PDF queue backlog > 20 jobs during form deadlines | Scale the private `gotenberg` service memory/replicas or increase `forms.render_pdf` worker concurrency. |

---

## 4. Load Test Baseline Targets (Phase 4 k6 Verification)

- **Target scenario**: 400 simultaneous clock-ins with liveness photos over a 2-minute window against staging.
- **Pass criteria**:
  - HTTP 5xx rate: `< 0.5%` (503 from concurrency guard with `Retry-After` is expected load-shedding, not a crash).
  - `/api/health/ready` remains `200 OK` throughout.
  - p95 latency on `POST /api/attendance`: `< 1,500 ms`.
  - Zero lost clock-ins after offline queue replay.
  - Every API route stays at `<= 30` SQL queries per request (enforced by dev query counter `X-Query-Count`).
