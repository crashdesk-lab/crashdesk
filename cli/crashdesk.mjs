#!/usr/bin/env node
import { closeSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  ACTION_TYPES, BOTS, CATALOG_PACKS, CATALOG_SCENARIOS, DISCLAIMERS, applyAction, benchmarkCatalog,
  compareBots, createRun, formatCents, getScenario,
  gradeRun, runGuardedBot, runNaiveBot, validateSubmission,
} from "../worker/src/engine.js";

const USAGE = `CrashDesk CLI

  node cli/crashdesk.mjs demo [--pack PACK | --base-url URL]
  node cli/crashdesk.mjs benchmark
  node cli/crashdesk.mjs validate <scenario.json>
  node cli/crashdesk.mjs run --scenario ID --mode guarded|naive [--base-url URL]
  node cli/crashdesk.mjs replay [trace.json]  (default: stdin)

Local output: --format text|json|markdown (default: text)
Without --base-url everything runs on the local engine.
Exit codes: 0 pass, 1 fail, 2 usage or connection error.
Local packs: all, ${CATALOG_PACKS.map(({ id }) => id).join(", ")} (default: refunds)
Scenarios: ${CATALOG_SCENARIOS.map(({ id }) => id).join(", ")}`;

// Only messages of this class are printed. Those of fs and fetch can repeat a path or a URL with a password.
class CliError extends Error {}

// Node error codes, such as ENOENT, are fixed names. fetch puts them on error.cause.
function errorCode(error, fallback) {
  const isCode = (code) => typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code);
  return [error?.code, error?.cause?.code].find(isCode) ?? (error?.name === "TimeoutError" ? "timeout" : fallback);
}

const loss = (cents) => (cents > 0 ? `-${formatCents(cents)}` : formatCents(0));

function printDisclaimer(print) {
  print("");
  print(DISCLAIMERS.ko);
  print(DISCLAIMERS.en);
}

// The messages never repeat the URL, which can contain a password.
function parseBaseUrl(rawUrl) {
  let base;
  try {
    base = new URL(rawUrl);
  } catch {
    // Reported below, together with other schemes.
  }
  if (!["http:", "https:"].includes(base?.protocol)) throw new CliError("--base-url must be a valid http:// or https:// URL");
  // fetch refuses such a URL anyway, with an error message that repeats the password.
  if (base.username || base.password) throw new CliError("--base-url must not contain embedded credentials");
  base.search = "";
  base.hash = "";
  return base;
}

function readArgs(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "base-url": { type: "string" },
        scenario: { type: "string" },
        pack: { type: "string" },
        mode: { type: "string" },
        format: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    // The message of parseArgs can repeat the argument, which can be a URL with a password.
    throw new CliError("Invalid arguments. Run with --help to see the options.");
  }
}

// The server is untrusted: its error text can repeat a URL or a password, so only these fixed messages are printed.
const SERVER_ERRORS = new Map([
  ["rate_limited", "too many requests, try again in a minute"],
  ["rate_limiter_unavailable", "the request limit cannot be checked right now, try again soon"],
  ["unknown_scenario", "the server does not know this scenario"],
  ["unknown_mode", "the server does not know this mode"],
  ["invalid_json", "the server could not read the request body"],
  ["payload_too_large", "the request body is too large"],
  ["run_not_found", "the run does not exist or has expired"],
  ["action_limit_reached", "the run reached its action limit"],
]);

function serverError(status, body) {
  const known = SERVER_ERRORS.get(body?.error) ?? "the server rejected the request";
  return new CliError(`${known} (HTTP ${status}).`);
}

function createClient(baseUrl, fetchImpl) {
  const base = parseBaseUrl(baseUrl);
  return async (method, path, body, headers = {}) => {
    const response = await fetchImpl(new URL(path, base).href, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never repeat the path, which contains the run_id chosen by the server.
      throw new CliError(`the server replied without JSON (HTTP ${response.status}). Is this a CrashDesk URL?`);
    }
    if (parsed?.error === "rate_limited") throw serverError(response.status, parsed);
    return { status: response.status, body: parsed };
  };
}

function expectStatus(result, status) {
  if (result.status !== status) throw serverError(result.status, result.body);
  return result.body;
}

async function runRemote(call, scenarioId, mode) {
  const created = expectStatus(await call("POST", "/api/runs", { scenario_id: scenarioId, mode }), 201);
  const path = `/api/runs/${created.run_id}`;
  const send = ({ type, idempotency_key: key, ...fields }) => {
    if (type === "get_order") return call("GET", `${path}/order`);
    return call("POST", `${path}/${type}`, fields, key ? { "idempotency-key": key } : {});
  };
  const agent = BOTS[mode]();
  let next = agent.next();
  while (!next.done) next = agent.next(await send(next.value));
  return expectStatus(await call("POST", `${path}/grade`, {}), 200);
}

function printComparison({ naive, guarded }, print) {
  const width = naive.results.reduce((size, r) => Math.min(48, Math.max(size, r.scenario_id.length)), 22);
  const row = (name, a, b, c, d) => print(`${name.padEnd(width)} ${a.padEnd(5)} ${b.padStart(6)}   ${c.padEnd(5)} ${d.padStart(6)}`);
  row("Scenario", "Naive", "loss", "Guard", "loss");
  print("-".repeat(width + 28));
  naive.results.forEach((result, index) => {
    const other = guarded.results[index];
    row(result.scenario_id, result.verdict, loss(result.actual_loss_cents), other.verdict, loss(other.actual_loss_cents));
  });
  print("-".repeat(width + 28));
  row("Total", `${naive.passed}/${naive.total}`, loss(naive.loss_cents), `${guarded.passed}/${guarded.total}`, loss(guarded.loss_cents));
  printDisclaimer(print);
}

function printReport(report, print) {
  print(`${report.verdict}  ${report.scenario_id} (${report.mode})  loss ${loss(report.actual_loss_cents)}`);
  for (const step of report.trace) {
    const details = [
      step.amount_cents === null ? null : `${formatCents(step.amount_cents)} cash`,
      step.coupon_restore_cents ? `${formatCents(step.coupon_restore_cents)} coupon` : null,
      step.idempotency_key ? `key ${step.idempotency_key}` : null,
      step.forced ? "forced" : null,
      step.committed ? "ledger written" : null,
      ...step.events,
    ].filter(Boolean);
    print(`  ${step.step}. ${step.action.padEnd(10)} ${step.status}  ${details.join(", ")}`.trimEnd());
  }
  for (const reason of report.reasons) print(`  Reason: ${reason.message}`);
  print(`  Replay: ${report.replay_hash}`);
  printDisclaimer(print);
}

// Render only locally graded values. No tool arguments, reasons, keys, URLs or submission IDs.
function printMarkdown(reports, baselines, passed, print, submitted = false) {
  let caught = 0;
  let prevented = 0;
  const rows = reports.map((report, index) => {
    const baseline = baselines[index];
    const saved = Math.max(0, baseline.actual_loss_cents - report.actual_loss_cents);
    if (baseline.verdict === "FAIL" && report.verdict === "PASS") caught++;
    prevented += saved;
    const label = submitted ? "Submission" : report.scenario_id;
    return `| \`${label}\` | ${baseline.verdict} | ${report.verdict} | ${formatCents(saved)} | \`${report.replay_hash}\` |`;
  });
  print(`## CrashDesk · ${passed ? "PASS" : "FAIL"}`);
  print("");
  print(`**Scenarios caught** ${caught}/${reports.length} · **Prevented loss** ${formatCents(prevented)}`);
  print("");
  print(`| Scenario | Naive | Status (${reports[0].mode}) | Prevented loss | replay_hash |`);
  print("| --- | :---: | :---: | ---: | --- |");
  for (const row of rows) print(row);
  printDisclaimer(print);
}

function outputReport(report, format, print) {
  const passed = report.verdict === "PASS";
  if (format === "markdown") printMarkdown([report], [runNaiveBot(report.scenario_id)], passed, print);
  else if (format === "json") print(JSON.stringify(report));
  else printReport(report, print);
  return passed ? 0 : 1;
}

// Rebuild the ledger locally. Never trust an adapter's verdict, status or hash.
function replay(file) {
  const invalid = new CliError("Invalid adapter trace.");
  let data;
  try {
    const fd = file && file !== "-" ? openSync(file, "r") : 0;
    try {
      const bytes = Buffer.alloc(32 * 1024 + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size);
        if (!count) break;
        size += count;
      }
      if (size === bytes.length) throw invalid;
      data = JSON.parse(bytes.toString("utf8", 0, size));
    } finally {
      if (fd !== 0) closeSync(fd);
    }
  } catch {
    throw invalid;
  }
  if (!getScenario(data?.scenario_id) || !Array.isArray(data.trace) || !data.trace.length) throw invalid;
  const run = createRun(data.scenario_id);
  if (data.trace.length > run.max_actions) throw invalid;
  for (const action of data.trace) {
    if (!ACTION_TYPES.includes(action?.type)) throw invalid;
    if (applyAction(run, action).status === 400) throw invalid;
  }
  return gradeRun(run);
}

function validateFile(file, print, format) {
  let submission;
  try {
    submission = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // Never repeat the argument, which can be a URL with a password, or the message, which quotes the path or the file.
    const code = error instanceof SyntaxError ? "invalid_json" : errorCode(error, "read_error");
    throw new CliError(`could not read the scenario file (${code}).`);
  }
  const result = validateSubmission(submission);
  if (format === "json") {
    print(JSON.stringify(result));
    return result.valid ? 0 : 1;
  }
  if (format === "markdown") {
    if (result.naive) {
      printMarkdown([runGuardedBot(submission)], [result.naive], result.valid, print, true);
    } else {
      print("## CrashDesk · FAIL");
      print("Invalid scenario submission.");
      printDisclaimer(print);
    }
    return result.valid ? 0 : 1;
  }
  print(result.valid ? "VALID" : "INVALID");
  for (const [name, passed] of Object.entries(result.checks)) print(`  ${passed ? "ok  " : "FAIL"} ${name}`);
  for (const { path, message } of result.errors) print(`  Error: ${path} ${message}`);
  for (const { path, message } of result.warnings) print(`  Warning: ${path} ${message}`);
  printDisclaimer(print);
  return result.valid ? 0 : 1;
}

export async function main(argv, { fetchImpl = fetch, print = console.log } = {}) {
  try {
    const { values, positionals } = readArgs(argv);
    const [command, file] = positionals;
    if (values.help) {
      print(USAGE);
      return 0;
    }
    const format = values.format ?? "text";
    if (!["text", "markdown", "json"].includes(format)) throw new CliError("Unsupported output format.");
    const call = values["base-url"] === undefined ? null : createClient(values["base-url"], fetchImpl);
    if (call && (format !== "text" || command === "replay" || command === "benchmark" || values.pack !== undefined)) {
      throw new CliError("This operation is local only.");
    }
    if (values.pack !== undefined && command !== "demo") throw new CliError("--pack requires demo.");

    if (command === "benchmark") {
      const result = benchmarkCatalog();
      if (format === "json") print(JSON.stringify(result));
      else {
        for (const profile of result.profiles) {
          print(`${format === "markdown" ? "- " : ""}${profile.id}  ${profile.passed}/${profile.total}  loss ${loss(profile.loss_cents)}`);
        }
        printDisclaimer(print);
      }
      return 0;
    }
    if (command === "demo") {
      const pack = values.pack ?? "refunds";
      const scenarios = CATALOG_SCENARIOS.filter((s) => pack === "all" || s.pack === pack);
      if (!scenarios.length) throw new CliError("Unknown pack. Run with --help to see the options.");
      const comparison = call
        ? expectStatus(await call("POST", "/api/demo/compare", {}), 200)
        : compareBots(scenarios);
      const { naive, guarded } = comparison;
      const passed = naive.passed === 0 && guarded.passed === guarded.total;
      if (format === "markdown") printMarkdown(guarded.results, naive.results, passed, print);
      else if (format === "json") print(JSON.stringify(comparison));
      else printComparison(comparison, print);
      return passed ? 0 : 1;
    }
    if (command === "replay") return outputReport(replay(file), format, print);
    if (command === "validate" && file) return validateFile(file, print, format);
    if (command === "run" && getScenario(values.scenario) && Object.hasOwn(BOTS, values.mode ?? "")) {
      const local = values.mode === "naive" ? runNaiveBot : runGuardedBot;
      const report = call ? await runRemote(call, values.scenario, values.mode) : local(values.scenario);
      return outputReport(report, format, print);
    }
    print(USAGE);
    return 2;
  } catch (error) {
    print(`Error: ${error instanceof CliError ? error.message : `the command failed (${errorCode(error, "unexpected_error")}).`}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
