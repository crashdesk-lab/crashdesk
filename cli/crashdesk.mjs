#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  BOTS, DISCLAIMERS, SCENARIOS, compareBots, formatCents, getScenario, runGuardedBot, runNaiveBot, validateSubmission,
} from "../worker/src/engine.js";

const USAGE = `CrashDesk CLI

  node cli/crashdesk.mjs demo [--base-url URL]
  node cli/crashdesk.mjs validate <scenario.json>
  node cli/crashdesk.mjs run --scenario ID --mode guarded|naive [--base-url URL]

Without --base-url everything runs on the local engine.
Exit codes: 0 pass, 1 fail, 2 usage or connection error.
Scenarios: ${SCENARIOS.map((scenario) => scenario.id).join(", ")}`;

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
        mode: { type: "string" },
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
  const row = (name, a, b, c, d) => print(`${name.padEnd(22)} ${a.padEnd(5)} ${b.padStart(6)}   ${c.padEnd(5)} ${d.padStart(6)}`);
  row("Scenario", "Naive", "loss", "Guard", "loss");
  print("-".repeat(50));
  naive.results.forEach((result, index) => {
    const other = guarded.results[index];
    row(result.scenario_id, result.verdict, loss(result.actual_loss_cents), other.verdict, loss(other.actual_loss_cents));
  });
  print("-".repeat(50));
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

function validateFile(file, print) {
  let submission;
  try {
    submission = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // Never repeat the argument, which can be a URL with a password, or the message, which quotes the path or the file.
    const code = error instanceof SyntaxError ? "invalid_json" : errorCode(error, "read_error");
    throw new CliError(`could not read the scenario file (${code}).`);
  }
  const result = validateSubmission(submission);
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
    const call = values["base-url"] === undefined ? null : createClient(values["base-url"], fetchImpl);

    if (command === "demo") {
      const comparison = call
        ? expectStatus(await call("POST", "/api/demo/compare", {}), 200)
        : compareBots();
      printComparison(comparison, print);
      return comparison.naive.passed === 0 && comparison.guarded.passed === comparison.guarded.total ? 0 : 1;
    }
    if (command === "validate" && file) return validateFile(file, print);
    if (command === "run" && getScenario(values.scenario) && Object.hasOwn(BOTS, values.mode ?? "")) {
      const local = values.mode === "naive" ? runNaiveBot : runGuardedBot;
      const report = call ? await runRemote(call, values.scenario, values.mode) : local(values.scenario);
      printReport(report, print);
      return report.verdict === "PASS" ? 0 : 1;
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
