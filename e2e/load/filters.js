import http from "k6/http";
import { check, sleep } from "k6";
import encoding from "k6/encoding";

/*
|--------------------------------------------------------------------------
| PLAN C TASK 9: UNIFIED FILTER ENGINE LOAD TEST (k6)
|--------------------------------------------------------------------------
|
| Target: 12,000-trainee seeded database (backend/test/fixtures/scale.cjs)
| Load:   50 VUs hitting GET /api/q/trainees with 20 representative filter specs
| Budget: p95 < 300 ms, error rate < 1%
|
| Usage:
|   k6 run -e BASE_URL=http://127.0.0.1:5000 \
|          -e AUTH_TOKEN=<coordinator_jwt> \
|          e2e/load/filters.js
|
*/

export const options = {
  vus: 50,
  duration: "60s",
  thresholds: {
    http_req_duration: ["p(95)<300"],
    http_req_failed: ["rate<0.01"],
  },
};

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:5000").replace(/\/+$/, "");
const AUTH_TOKEN = __ENV.AUTH_TOKEN || "";

function encodeSpec(spec) {
  return encoding.b64encode(JSON.stringify(spec), "rawurl");
}

const SPECS = [
  { all: [], any: [], not: [] },
  { all: [{ dim: "deployment_status", op: "in", values: ["deployed"] }], any: [], not: [] },
  { all: [{ dim: "hours_band", op: "in", values: ["0-25"] }], any: [], not: [] },
  { all: [{ dim: "hours_band", op: "in", values: ["25-50"] }], any: [], not: [] },
  { all: [{ dim: "hours_band", op: "in", values: ["50-75"] }], any: [], not: [] },
  { all: [{ dim: "hours_band", op: "in", values: ["75-99"] }], any: [], not: [] },
  { all: [{ dim: "hours_band", op: "in", values: ["100"] }], any: [], not: [] },
  { all: [{ dim: "needs_support", op: "eq", values: [true] }], any: [], not: [] },
  { all: [{ dim: "needs_support", op: "eq", values: [false] }], any: [], not: [] },
  { all: [{ dim: "docs_missing", op: "between", from: 1 }], any: [], not: [] },
  { all: [{ dim: "docs_pending", op: "between", from: 1 }], any: [], not: [] },
  { all: [{ dim: "docs_rejected", op: "between", from: 1 }], any: [], not: [] },
  { all: [{ dim: "missing_dtr_streak", op: "between", from: 3 }], any: [], not: [] },
  { all: [{ dim: "weeks_without_journal", op: "between", from: 2 }], any: [], not: [] },
  { all: [{ dim: "evaluation_status", op: "isEmpty" }], any: [], not: [] },
  { all: [{ dim: "q", op: "text", values: ["Juan"] }], any: [], not: [] },
  { all: [{ dim: "q", op: "text", values: ["Dela Cruz"] }], any: [], not: [] },
  { all: [{ dim: "deployment_status", op: "in", values: ["deployed"] }], any: [], not: [{ dim: "hours_band", op: "in", values: ["100"] }] },
  { all: [{ dim: "hours_rendered", op: "between", from: 100, to: 300 }], any: [], not: [] },
  { all: [{ dim: "needs_support", op: "eq", values: [true] }, { dim: "deployment_status", op: "in", values: ["deployed"] }], any: [], not: [] },
].map(encodeSpec);

export default function () {
  const f = SPECS[Math.floor(Math.random() * SPECS.length)];
  const headers = AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
  const res = http.get(`${BASE_URL}/api/q/trainees?f=${f}&page=1&size=25`, { headers });
  check(res, {
    "status is 200": (r) => r.status === 200,
    "returns rows array": (r) => {
      try {
        return Array.isArray(r.json("rows"));
      } catch {
        return false;
      }
    },
  });
  sleep(0.2);
}
