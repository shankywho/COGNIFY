// k6 open-model load: starts workflow runs at a fixed arrival rate.
//   k6 run -e BASE_URL=http://localhost:3310 -e TOKEN=... -e WORKFLOW_ID=bench-workflow \
//          -e RATE=20 -e DURATION=30s benchmarks/load.js
// Only measures ingress (POST /run -> 202). End-to-end run latency comes from
// benchmarks/report.ts, which reads run timestamps from Postgres.
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const rejected = new Counter("runs_rejected");

export const options = {
  scenarios: {
    runs: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.RATE || 10),
      timeUnit: "1s",
      duration: __ENV.DURATION || "30s",
      preAllocatedVUs: 50,
      maxVUs: 400,
    },
  },
  summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
};

export default function () {
  const res = http.post(
    `${__ENV.BASE_URL}/api/workflows/${__ENV.WORKFLOW_ID}/run`,
    JSON.stringify({ inputVariables: { message: `ticket ${__VU}-${__ITER}: I was charged twice` } }),
    { headers: { "content-type": "application/json", authorization: `Bearer ${__ENV.TOKEN}` } }
  );
  if (!check(res, { "202 accepted": (r) => r.status === 202 })) rejected.add(1);
}
