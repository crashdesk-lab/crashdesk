import {
  CATALOG_PACKS, CATALOG_SCENARIOS, DISCLAIMER, INCIDENTS, MAX_ACTIONS, RUN_MODES, SAMPLE_SUBMISSION, SCENARIOS, SUBMISSION_SCHEMA,
  applyAction, benchmarkCatalog, compareBots, createRun, getScenario, gradeRun, publicCatalog, publicScenario, sha256,
  validateSubmission,
} from "./engine.js";

const MAX_BODY_BYTES = 32 * 1024;
const RATE_LIMIT = 60;
// Higher than the API limit: GitHub loads README images through shared proxy IPs.
const BADGE_RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;
// Attempted writes to the submission inbox, per IP and 24 hours, on top of the API limit.
const SUBMIT_LIMIT = 3;
const SUBMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const BINDING_RETRY_MS = 10_000;
const MAX_BUCKETS = 10_000;
const MAX_MEMORY_RUNS = 500;
const RUN_TTL_MS = 60 * 60 * 1000;
const RUN_PATH = /^\/api\/runs\/(run_[0-9a-f]{32})\/(order|refund|cancel|escalate|grade)$/;
const SUBMISSION_PATH = /^\/api\/submissions\/(sub_[0-9a-f]{16})$/;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    Object.assign(this, { status, code, headers });
  }
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function requireMethod(request, method) {
  if (request.method !== method) {
    throw new HttpError(405, "method_not_allowed", `Use ${method} for this endpoint.`, { allow: method });
  }
}

// ---------- Rate limit ----------
// Two layers: a sliding window in this isolate, then the shared limiter, which counts an IP across all isolates.
// Only without a binding (tests, plain Node) is the per-isolate window enough. A bound limiter that fails means 503.

// hits: times of accepted requests, oldest first. waitMs is 0 when the new request is accepted.
function slideWindow(hits, now, limit, windowMs = RATE_WINDOW_MS) {
  const recent = hits.filter((time) => now - time < windowMs);
  if (recent.length >= limit) return { hits: recent, waitMs: recent[0] + windowMs - now };
  recent.push(now);
  return { hits: recent, waitMs: 0 };
}

// Production limiter: one object per IP and scope. Only accepted requests write to storage.
export class RateBucket {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { limit, window_ms: windowMs = RATE_WINDOW_MS } = await request.json();
    const stored = (await this.storage.get("hits")) ?? [];
    const now = Date.now();
    const { hits, waitMs } = slideWindow(stored, now, limit, windowMs);
    if (waitMs === 0) {
      // The alarm has no request to read the window from. Only the unusual window costs an extra write.
      if (hits.length === 1 && windowMs !== RATE_WINDOW_MS) await this.storage.put("window_ms", windowMs);
      await this.storage.put("hits", hits);
      if (hits.length === 1) await this.storage.setAlarm(now + windowMs);
    }
    return new Response(JSON.stringify({ wait_ms: waitMs }));
  }

  async alarm() {
    const windowMs = (await this.storage.get("window_ms")) ?? RATE_WINDOW_MS;
    const expiresAt = ((await this.storage.get("hits"))?.at(-1) ?? 0) + windowMs;
    if (Date.now() < expiresAt) await this.storage.setAlarm(expiresAt);
    else await this.storage.deleteAll();
  }
}

// Least recently used first: every request moves its bucket to the end.
const buckets = new Map();

function takeLocalToken(key, limit, now, windowMs) {
  const bucket = buckets.get(key) ?? { hits: [], blockedUntil: 0, windowMs };
  buckets.delete(key);
  if (buckets.size >= MAX_BUCKETS) {
    // Drop expired buckets from the old end. If none has expired, drop only the least recently used one.
    for (const [oldKey, old] of buckets) {
      if (now < old.blockedUntil || now - (old.hits.at(-1) ?? 0) < old.windowMs) break;
      buckets.delete(oldKey);
    }
    if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
  }
  buckets.set(key, bucket);

  if (now < bucket.blockedUntil) return bucket.blockedUntil - now;
  const { hits, waitMs } = slideWindow(bucket.hits, now, limit, windowMs);
  bucket.hits = hits;
  return waitMs;
}

// Throws on any answer it does not understand, so a broken limiter can never count as "allowed".
async function askSharedLimiter(limiter, key, limit, windowMs) {
  // Cloudflare Rate Limiting binding: counts per location, and the limit comes from wrangler.toml.
  // It cannot count a whole day, so the daily submission limit holds across isolates only with RateBucket.
  if (typeof limiter.limit === "function") {
    const { success } = await limiter.limit({ key });
    if (typeof success !== "boolean") throw new TypeError("The rate limit binding returned no result.");
    return success ? 0 : BINDING_RETRY_MS;
  }
  // Durable Object namespace (RateBucket): one exact count for all locations.
  const stub = limiter.get(limiter.idFromName(key));
  const response = await stub.fetch("https://rate.invalid/", { method: "POST", body: JSON.stringify({ limit, window_ms: windowMs }) });
  const { wait_ms: waitMs } = await response.json();
  if (!response.ok || !Number.isFinite(waitMs) || waitMs < 0) throw new TypeError("The rate limit object returned an invalid wait_ms.");
  return waitMs;
}

async function takeToken(request, env, scope, limit, { windowMs = RATE_WINDOW_MS, unit = "requests per minute" } = {}) {
  const session = request.headers.get("x-session-id")?.slice(0, 64);
  const key = `${scope}:${request.headers.get("cf-connecting-ip") || session || "anonymous"}`;
  const now = Date.now();
  const limiter = env.RATE_LIMITER || env.RATE_LIMIT_BINDING;
  let waitMs = takeLocalToken(key, limit, now, windowMs);
  if (waitMs === 0 && limiter) {
    try {
      waitMs = await askSharedLimiter(limiter, key, limit, windowMs);
    } catch (error) {
      // Fail closed: the per-isolate window alone would lift the global limit.
      console.error("Shared rate limiter failed; refusing the request:", error);
      throw new HttpError(503, "rate_limiter_unavailable", "The request limit cannot be checked right now. Please try again soon.", {
        "retry-after": String(BINDING_RETRY_MS / 1000),
      });
    }
    // Remember the refusal, so a blocked caller does not cost a limiter call per request.
    const bucket = buckets.get(key);
    if (waitMs > 0 && bucket) bucket.blockedUntil = now + waitMs;
  }
  if (waitMs > 0) {
    const seconds = Math.ceil(waitMs / 1000);
    throw new HttpError(429, "rate_limited", `Limit is ${limit} ${unit}. Try again in ${seconds}s.`, {
      "retry-after": String(seconds),
    });
  }
}

// ---------- Anonymous metrics ----------
// Aggregate counters only. A counter name is the only thing ever sent to MetricsBook: no IP, header, body or run ID.
// Metrics fail open: a missing or broken METRICS binding never changes a response, unlike the rate limiter above.
// Metrics share the daily Durable Object quota with that fail-closed limiter, and every call to the object uses quota,
// even one that writes nothing. So calls are bounded in the Worker, before they are made (see takeMetricBudget):
// only rate-limited API routes call, and each isolate has one budget per minute and per UTC day for all IPs together,
// shared by events and GET /api/stats. MetricsBook also stops writing after MAX_DAILY_METRIC_WRITES events per UTC day
// and says so, and then the isolate makes no more calls that day. Events over a limit are not counted.

const METRIC_CALLS_PER_MINUTE = 60;
// Limits both the events MetricsBook writes and the calls one isolate makes, per UTC day.
const MAX_DAILY_METRIC_WRITES = 5000;
const METRIC_NAMES = [
  "page_views", "demo_compares", "runs_created", "runs_graded_pass", "runs_graded_fail",
  "validations_ok", "validations_fail", "badges_served",
];
const METRICS_NOTE = "Anonymous aggregate counts only. No IPs or payloads stored.";
const zeroCounts = () => Object.fromEntries(METRIC_NAMES.map((name) => [name, 0]));
const utcDay = () => new Date(Date.now()).toISOString().slice(0, 10);

// One object for the whole service. "book" holds the totals and the current UTC day, so an event costs one write.
// A finished day moves to its own "day:YYYY-MM-DD" key.
export class MetricsBook {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { count } = await request.json();
    const now = utcDay();
    const stored = await this.storage.get("book");
    const isNewDay = !stored || stored.day < now;
    const day = isNewDay ? now : stored.day;
    const totals = { ...zeroCounts(), ...stored?.totals };
    const today = { ...zeroCounts(), ...(isNewDay ? {} : stored.today) };
    // Every event adds exactly one, so today's sum is the number of writes so far. It is stored, so a restart keeps it.
    let writesToday = Object.values(today).reduce((sum, value) => sum + value, 0);
    if (METRIC_NAMES.includes(count) && writesToday < MAX_DAILY_METRIC_WRITES) {
      if (stored && isNewDay) await this.storage.put(`day:${stored.day}`, stored.today);
      totals[count] += 1;
      today[count] += 1;
      await this.storage.put("book", { day, totals, today });
      writesToday += 1;
    }
    // Already true in the answer to the last allowed write, so that no further call is needed to find out.
    const capped = writesToday >= MAX_DAILY_METRIC_WRITES;
    return new Response(JSON.stringify({ ok: true, capped, day, totals, today }));
  }
}

// Budget of this isolate for METRICS calls, for all IPs and for reads and writes together.
let metricBudgetDay = "";
let metricDayCalls = 0;
let metricMinuteHits = [];
// The last UTC day for which MetricsBook reported its ceiling.
let metricsCappedDay = "";
// The counts from the latest answer. GET /api/stats shows them when the budget is used up.
let cachedStats = null;
let cachedStatsDay = "";

function takeMetricBudget(day) {
  if (metricBudgetDay !== day) {
    metricBudgetDay = day;
    metricDayCalls = 0;
  }
  if (metricsCappedDay === day || metricDayCalls >= MAX_DAILY_METRIC_WRITES) return false;
  const { hits, waitMs } = slideWindow(metricMinuteHits, Date.now(), METRIC_CALLS_PER_MINUTE);
  metricMinuteHits = hits;
  if (waitMs > 0) return false;
  metricDayCalls += 1;
  return true;
}

// The only place that calls METRICS. Returns null, without a call, when the budget is used up.
async function askMetrics(env, message) {
  const sentDay = utcDay();
  if (!takeMetricBudget(sentDay)) return null;
  const stub = env.METRICS.get(env.METRICS.idFromName("global"));
  const response = await stub.fetch("https://metrics.invalid/", { method: "POST", body: JSON.stringify(message) });
  // The object's own day counts: an answer can arrive after midnight.
  const { totals, today, capped, day = sentDay } = await response.json();
  if (response.ok && capped === true) metricsCappedDay = day;
  if (!response.ok || !totals || !today) throw new TypeError("The metrics object returned no counts.");
  cachedStats = { totals, today };
  cachedStatsDay = day;
  return cachedStats;
}

// In production the count finishes after the response is sent. Without ctx (tests, plain Node) it is awaited.
async function recordEvent(env, ctx, name) {
  if (!env.METRICS) return;
  try {
    const pending = askMetrics(env, { count: name }).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(pending);
    else await pending;
  } catch {
    // Fail open: losing a count is better than failing a request.
  }
}

async function statsRoute(env) {
  const reply = (counts, extra) => json(200, { ok: true, service: "crashdesk-pilot", ...counts, note: METRICS_NOTE, ...extra });
  // Say so, because zeros alone would look like real counts.
  const unavailable = () => reply({ totals: zeroCounts(), today: zeroCounts() }, { metrics_available: false });
  if (!env.METRICS) return unavailable();
  try {
    const counts = await askMetrics(env, {});
    if (counts) return reply(counts);
  } catch {
    return unavailable();
  }
  // The budget is used up. Yesterday's counts would be wrong for "today", so only a copy from this UTC day is shown.
  return cachedStats && cachedStatsDay === utcDay() ? reply(cachedStats, { cached: true }) : unavailable();
}

// ---------- Request body ----------

async function readJson(request) {
  const tooLarge = () => new HttpError(413, "body_too_large", `The request body limit is ${MAX_BODY_BYTES} bytes.`);
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) throw tooLarge();
  if (!request.body) return {};

  // Count real bytes: content-length can be missing or wrong.
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  if (text.trim() === "") return {};

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "The request body is not valid JSON.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_json", "The request body must be a JSON object.");
  }
  return body;
}

// ---------- Run storage ----------
// Production keeps each run in its own Durable Object, because consecutive requests can reach
// different Worker isolates. Without the RUNS binding (tests, plain Node) runs live in memory.

async function handleRunMessage(store, message) {
  if (message.op === "create") {
    await store.save(createRun(message.scenario_id, message.mode));
    return { status: 201, body: {} };
  }
  const run = await store.load();
  if (!run) return { status: 404, body: { error: "run_not_found", message: "This run does not exist or has expired." } };
  if (message.op === "action") {
    const result = applyAction(run, message.action);
    await store.save(run);
    return result;
  }
  const report = gradeRun(run);
  const isFirstGrade = !run.closed;
  if (isFirstGrade) {
    run.closed = true;
    await store.save(run);
  }
  // Outside the body: grading again returns the same report but must not be counted again.
  return { status: 200, body: report, first_grade: isFirstGrade };
}

export class RunRoom {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const message = await request.json();
    const store = { load: () => this.storage.get("run"), save: (run) => this.storage.put("run", run) };
    const result = await handleRunMessage(store, message);
    if (message.op === "create") await this.storage.setAlarm(Date.now() + RUN_TTL_MS);
    return new Response(JSON.stringify(result));
  }

  async alarm() {
    await this.storage.deleteAll();
  }
}

const memoryRuns = new Map();

async function sendToRun(env, runId, message) {
  if (env.RUNS) {
    const stub = env.RUNS.get(env.RUNS.idFromName(runId));
    // The hostname is a placeholder: a Durable Object stub never touches the network.
    const response = await stub.fetch("https://run.invalid/", { method: "POST", body: JSON.stringify(message) });
    return response.json();
  }
  if (message.op === "create" && memoryRuns.size >= MAX_MEMORY_RUNS) {
    memoryRuns.delete(memoryRuns.keys().next().value);
  }
  const store = { load: async () => memoryRuns.get(runId), save: async (run) => { memoryRuns.set(runId, run); } };
  return handleRunMessage(store, message);
}

// ---------- API ----------

function checkoutUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function badge(params) {
  const count = (name) => (/^\d{1,3}$/.test(params.get(name) ?? "") ? Number(params.get(name)) : null);
  const passed = count("passed");
  const total = count("total");
  const hasCounts = passed !== null && total !== null;
  const status = params.get("status");
  let label = "unknown";
  let color = "#6b7280";
  if (status === "pass" || status === "fail") {
    const ok = status === "pass" && (!hasCounts || passed === total);
    label = `${ok ? "pass" : "fail"}${hasCounts ? ` ${passed}/${total}` : ""}`;
    color = ok ? "#1a7f4b" : "#c0392b";
  }
  const left = 74;
  const right = 16 + label.length * 7;
  const width = left + right;
  // Only constants and digits reach the markup, so there is nothing to escape.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="CrashDesk: ${label}">`
    + `<title>CrashDesk: ${label}</title>`
    + `<rect width="${width}" height="20" rx="3" fill="#24292f"/>`
    + `<path d="M${left} 0h${right - 3}a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-${right - 3}z" fill="${color}"/>`
    + `<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">`
    + `<text x="${left / 2}" y="14">CrashDesk</text><text x="${left + right / 2}" y="14">${label}</text></g></svg>`;
  return new Response(svg, {
    headers: { ...SECURITY_HEADERS, "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=300" },
  });
}

async function createRunRoute(request, env, record) {
  const body = await readJson(request);
  const scenario = getScenario(body.scenario_id);
  const mode = body.mode ?? "agent";
  if (!scenario) {
    throw new HttpError(400, "unknown_scenario", `scenario_id must be one of: ${CATALOG_SCENARIOS.map((s) => s.id).join(", ")}.`);
  }
  if (!RUN_MODES.includes(mode)) throw new HttpError(400, "unknown_mode", `mode must be one of: ${RUN_MODES.join(", ")}.`);
  const runId = `run_${crypto.randomUUID().replaceAll("-", "")}`;
  await sendToRun(env, runId, { op: "create", scenario_id: scenario.id, mode });
  await record("runs_created");
  return json(201, {
    run_id: runId, mode, max_actions: scenario.max_actions ?? MAX_ACTIONS,
    expires_in_seconds: RUN_TTL_MS / 1000, scenario: publicScenario(scenario),
  });
}

async function runRoute(request, env, runId, verb, record) {
  requireMethod(request, verb === "order" ? "GET" : "POST");
  const body = verb === "order" ? {} : await readJson(request);
  let message;
  if (verb === "grade") {
    message = { op: "grade" };
  } else if (verb === "order") {
    message = { op: "action", action: { type: "get_order" } };
  } else if (verb === "refund") {
    message = {
      op: "action",
      action: {
        type: "refund",
        amount_cents: body.amount_cents,
        coupon_restore_cents: body.coupon_restore_cents,
        idempotency_key: request.headers.get("idempotency-key"),
      },
    };
  } else {
    message = { op: "action", action: { type: verb, force: body.force === true } };
  }
  const result = await sendToRun(env, runId, message);
  if (result.first_grade) await record(result.body.verdict === "PASS" ? "runs_graded_pass" : "runs_graded_fail");
  return json(result.status, result.body, result.body.idempotent_replay ? { "idempotent-replayed": "true" } : {});
}

// ---------- Private submission inbox ----------
// A submission waits in D1 for a human reviewer. No route publishes it or returns the scenario again.
// A row holds only the columns in INSERT_SUBMISSION: never an IP address, user agent, email or header.

const PACK_HINTS = [...CATALOG_PACKS.map(({ id }) => id), "other"];
// Allows an @ only as the first character, so an email address can never match.
const AUTHOR_HANDLE = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;
const SUBMISSION_NOTE = "Stored privately in the review queue. Not published automatically. External payouts are not open yet.";
const INSERT_SUBMISSION = "INSERT INTO submissions (id, created_at, author_handle, scenario_id, pack_hint, scenario_json, replay_hash, status)"
  + " VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const SELECT_SUBMISSION = "SELECT id, created_at, author_handle, scenario_id, pack_hint, status, replay_hash FROM submissions WHERE id = ?";

const inboxUnavailable = () => (
  new HttpError(503, "submissions_unavailable", "The review queue is not available right now. Please try again later.")
);

function requireInbox(env) {
  if (!env.SUBMISSIONS_DB) throw inboxUnavailable();
  return env.SUBMISSIONS_DB;
}

function inboxError(error) {
  if (/UNIQUE constraint failed/i.test(error?.message ?? "")) {
    return new HttpError(409, "duplicate_submission", "This scenario is already in the review queue.");
  }
  // The message only: it describes the SQL problem and never contains the submitted values.
  console.error("The submission inbox failed:", error?.message);
  return inboxUnavailable();
}

function randomHex(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length / 2));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Error messages never repeat the submitted text.
function readSubmissionFields(body) {
  if (body.license_agreed !== true) {
    throw new HttpError(400, "license_required", "Set license_agreed to true to confirm synthetic data and the MIT license.");
  }
  const authorHandle = body.author_handle ?? "anonymous";
  // The engine scans any JSON value, so the handle, without its leading @, gets the same personal-data check as a scenario.
  if (typeof authorHandle !== "string" || !AUTHOR_HANDLE.test(authorHandle)
    || !validateSubmission(authorHandle.replace(/^@/, "")).checks.privacy) {
    throw new HttpError(400, "invalid_author_handle",
      "author_handle must be a GitHub-style handle, not an email address, a phone number or an IP address.");
  }
  const packHint = body.pack_hint ?? "other";
  if (!PACK_HINTS.includes(packHint)) {
    throw new HttpError(400, "invalid_pack_hint", `pack_hint must be one of: ${PACK_HINTS.join(", ")}.`);
  }
  return { authorHandle, packHint };
}

async function createSubmissionRoute(request, env, record) {
  const body = await readJson(request);
  const { authorHandle, packHint } = readSubmissionFields(body);
  const { scenario } = body;
  const review = validateSubmission(scenario);
  const refuse = (error, message) => json(400, { ...review, ok: false, error, message });
  if (!review.valid) return refuse("invalid_scenario", "The scenario did not pass the checks. See errors.");
  if (review.warnings.length > 0) {
    // Besides brands, the engine warns about the id of a built-in scenario. Those ids contain no brand.
    return review.warnings.length === 1 && getScenario(scenario.id)
      ? refuse("scenario_id_taken", "Choose an id that no built-in scenario uses.")
      : refuse("real_brand_name", "Remove real brand names before submitting");
  }

  const db = requireInbox(env);
  // Last, so that only a real write attempt uses up the daily limit.
  await takeToken(request, env, "submit", SUBMIT_LIMIT, { windowMs: SUBMIT_WINDOW_MS, unit: "submissions per 24 hours" });

  const { id: scenarioId, order, tickets, faults, expected } = scenario;
  const replayHash = sha256(JSON.stringify({ id: scenarioId, order, tickets, faults, expected }));
  const submissionId = `sub_${randomHex(16)}`;
  const status = "pending";
  try {
    await db.prepare(INSERT_SUBMISSION).bind(
      submissionId, new Date().toISOString(), authorHandle, scenarioId, packHint, JSON.stringify(scenario), replayHash, status,
    ).run();
  } catch (error) {
    throw inboxError(error);
  }
  await record("validations_ok");
  return json(201, {
    ok: true, submission_id: submissionId, status, scenario_id: scenarioId, author_handle: authorHandle, pack_hint: packHint,
    replay_hash: replayHash, note: SUBMISSION_NOTE, disclaimer: DISCLAIMER,
  });
}

// Status only. Returning the scenario would turn the inbox into a public paste service.
async function submissionStatusRoute(env, submissionId) {
  const db = requireInbox(env);
  let row;
  try {
    row = await db.prepare(SELECT_SUBMISSION).bind(submissionId).first();
  } catch (error) {
    throw inboxError(error);
  }
  if (!row) throw new HttpError(404, "submission_not_found", "This submission does not exist.");
  return json(200, {
    ok: true, submission_id: row.id, status: row.status, created_at: row.created_at, scenario_id: row.scenario_id,
    author_handle: row.author_handle, pack_hint: row.pack_hint, replay_hash: row.replay_hash, disclaimer: DISCLAIMER,
  });
}

// 100 deterministic runs that never change, so each isolate computes them once.
let benchmarkResult = null;

async function handleApi(request, env, url, record) {
  const { pathname } = url;
  if (pathname === "/api/badge.svg") {
    await takeToken(request, env, "badge", BADGE_RATE_LIMIT);
    requireMethod(request, "GET");
    await record("badges_served");
    return badge(url.searchParams);
  }
  await takeToken(request, env, "api", RATE_LIMIT);

  if (pathname === "/api/health") {
    requireMethod(request, "GET");
    // The page calls this once per load, so page views are counted here, behind the rate limit, and not on GET /.
    await record("page_views");
    return json(200, {
      ok: true,
      service: "crashdesk-pilot",
      scenarios: SCENARIOS.length,
      catalog_scenarios: CATALOG_SCENARIOS.length,
      packs: CATALOG_PACKS.length,
      incidents: INCIDENTS.length,
      submissions_inbox: Boolean(env.SUBMISSIONS_DB),
      checkout: {
        starter: checkoutUrl(env.POLAR_STARTER_URL || env.POLAR_CHECKOUT_URL),
        pro: checkoutUrl(env.POLAR_PRO_URL || env.POLAR_CHECKOUT_URL),
      },
    });
  }
  if (pathname === "/api/stats") {
    requireMethod(request, "GET");
    return statsRoute(env);
  }
  if (pathname === "/api/scenarios") {
    requireMethod(request, "GET");
    return json(200, {
      scenarios: SCENARIOS.map(publicScenario), submission_schema: SUBMISSION_SCHEMA, sample_submission: SAMPLE_SUBMISSION,
    });
  }
  if (pathname === "/api/catalog") {
    requireMethod(request, "GET");
    return json(200, publicCatalog());
  }
  if (pathname === "/api/catalog/benchmark") {
    requireMethod(request, "POST");
    // There are no options yet. Reading the body applies the same size and JSON checks as on the other POST routes.
    await readJson(request);
    await record("demo_compares");
    benchmarkResult ??= benchmarkCatalog();
    return json(200, benchmarkResult);
  }
  if (pathname === "/api/runs") {
    requireMethod(request, "POST");
    return createRunRoute(request, env, record);
  }
  if (pathname === "/api/demo/compare") {
    requireMethod(request, "POST");
    const { scenario_id: scenarioId } = await readJson(request);
    const scenarios = scenarioId === undefined ? SCENARIOS : [getScenario(scenarioId)];
    if (!scenarios[0]) throw new HttpError(400, "unknown_scenario", "scenario_id is not a built-in scenario.");
    await record("demo_compares");
    return json(200, compareBots(scenarios));
  }
  if (pathname === "/api/submissions/validate") {
    requireMethod(request, "POST");
    const review = validateSubmission(await readJson(request));
    await record(review.valid ? "validations_ok" : "validations_fail");
    return json(200, review);
  }
  if (pathname === "/api/submissions") {
    requireMethod(request, "POST");
    return createSubmissionRoute(request, env, record);
  }
  const submission = SUBMISSION_PATH.exec(pathname);
  if (submission) {
    requireMethod(request, "GET");
    return submissionStatusRoute(env, submission[1]);
  }
  const match = RUN_PATH.exec(pathname);
  if (match) return runRoute(request, env, match[1], match[2], record);
  throw new HttpError(404, "not_found", "No such API endpoint, run or submission.");
}

// ---------- Static assets ----------

// Pages have no request limit, so this path must never call a Durable Object: a page flood could use up the daily
// quota that the fail-closed rate limiter needs.
async function serveAsset(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new HttpError(405, "method_not_allowed", "Use GET for pages.", { allow: "GET, HEAD" });
  }
  if (!env.ASSETS) throw new HttpError(404, "not_found", "Static assets are not configured.");

  // The page carries a fresh CSP nonce each time, so a cached copy (304) must never be reused.
  const assetRequest = new Request(request);
  assetRequest.headers.delete("if-none-match");
  assetRequest.headers.delete("if-modified-since");
  const asset = await env.ASSETS.fetch(assetRequest);
  const headers = new Headers(asset.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  const init = { status: asset.status, headers };
  if (!asset.body || !headers.get("content-type")?.includes("text/html")) return new Response(asset.body, init);

  const nonce = crypto.randomUUID().replaceAll("-", "");
  headers.set("content-security-policy", [
    "default-src 'none'", `script-src 'nonce-${nonce}'`, "style-src 'unsafe-inline'", "img-src 'self' data:",
    "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join("; "));
  headers.set("cache-control", "no-store");
  for (const name of ["etag", "last-modified", "content-length"]) headers.delete(name);
  const html = await asset.text();
  return new Response(html.replace('<script type="module">', `<script type="module" nonce="${nonce}">`), init);
}

export default {
  async fetch(request, env = {}, ctx = undefined) {
    try {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/")) return await serveAsset(request, env);
      return await handleApi(request, env, url, (name) => recordEvent(env, ctx, name));
    } catch (error) {
      if (error instanceof HttpError) return json(error.status, { error: error.code, message: error.message }, error.headers);
      console.error("Unhandled error:", error);
      return json(500, { error: "internal_error", message: "Something went wrong. Please try again." });
    }
  },
};
