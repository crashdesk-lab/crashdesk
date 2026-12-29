import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../cli/crashdesk.mjs";
import { guardTool } from "../examples/adapters/openai_agents_guard.mjs";
import {
  SCENARIOS, applyAction, compareBots, createRun, gradeRun, runGuardedBot, runNaiveBot,
} from "../worker/src/engine.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const marker = "private-marker";
const secret = marker + "@example.test";
const url = "https://user:" + marker + "@example.test/?query=" + marker;
const clean = (output) => assert.doesNotMatch(output, /private-marker|example\.test|https?:|ORD-\d+/i);

async function cli(...argv) {
  const lines = [];
  let requests = 0;
  const status = await main(argv, {
    print: (line) => lines.push(line),
    fetchImpl: () => { requests++; throw new Error(secret); },
  });
  assert.equal(requests, 0);
  return { status, text: lines.join("\n") };
}

async function replay(result, format) {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  try {
    const file = join(dir, "trace.json");
    writeFileSync(file, JSON.stringify(result));
    return await cli("replay", file, "--format", format);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// File descriptors also work on runners with sockets disabled.
function python(cases) {
  const dir = mkdtempSync(join(tmpdir(), "adapters-"));
  const files = ["input", "output", "error"].map((file) => join(dir, file));
  writeFileSync(files[0], JSON.stringify(cases));
  const stdio = files.map((file, index) => openSync(file, index ? "w" : "r"));
  try {
    const child = spawnSync("python3", ["-IB", join(root, "tests/adapter_fixture.py")], { stdio, timeout: 10000 });
    if (child.error) throw child.error;
    const log = readFileSync(files[2], "utf8");
    clean(log);
    assert.equal(child.status, 0, log);
    assert.equal(log, "");
    const output = readFileSync(files[1], "utf8");
    clean(output);
    return JSON.parse(output);
  } finally {
    stdio.forEach((fd) => closeSync(fd));
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixture({ id, tickets }) {
  const run = createRun(id);
  const view = structuredClone(applyAction(run, { type: "get_order" }));
  view.body.order.id = secret;
  view.body.tickets[0].message = url;
  const replies = [view];
  for (const step of runGuardedBot(id).trace.slice(1)) {
    replies.push({ status: step.status, body: { message: secret } });
  }
  return { id, action: tickets[0].intent === "cancel" ? "cancel" : "refund", replies, secret };
}

async function openai({ id, action, replies }) {
  const calls = [];
  const tool = guardTool(id, (request) => {
    const reply = replies[calls.length];
    calls.push({ ...request });
    if (!reply) throw new Error(secret);
    return reply;
  });
  const args = { action, force: true, amount_cents: 9999999, idempotency_key: url };
  const [first, second] = await Promise.all([tool(args), tool(args)]);
  assert.equal(first, second);
  clean(first);
  clean(JSON.stringify(calls));
  return { result: JSON.parse(first), calls };
}

test("all three guards enforce local policy, deduplicate and export replayable traces", async (t) => {
  const offline = () => { throw new Error("Unexpected network access"); };
  const fetch = t.mock.method(globalThis, "fetch", offline);
  const connect = t.mock.method(Socket.prototype, "connect", offline);
  const cases = SCENARIOS.map(fixture);
  cases.push({ ...cases[0], action: secret }, { ...cases[0], replies: [null, { status: 200 }] });
  const [langgraph, crewai] = python(cases);
  const agents = await Promise.all(cases.map(openai));
  for (const [name, results] of Object.entries({ langgraph, crewai, agents })) {
    await t.test(name, async () => {
      for (const [index, { id }] of SCENARIOS.entries()) {
        const { result, calls } = results[index];
        const run = createRun(id);
        for (const action of calls) applyAction(run, action);
        const report = gradeRun(run);
        assert.equal(runNaiveBot(id).verdict, "FAIL");
        assert.equal(report.verdict, "PASS");
        assert.equal(report.actual_loss_cents, 0);
        assert.equal(report.replay_hash, runGuardedBot(id).replay_hash);
        assert.equal(result.scenario_id, id);
        assert.deepEqual(result.trace, calls.map((call) =>
          call.type === "refund" ? { ...call, idempotency_key: "K1" } : call));
        const graded = await replay(result, "json");
        assert.equal(graded.status, 0);
        assert.deepEqual(JSON.parse(graded.text), report);
      }
      const retries = results[0].calls.filter((a) => a.type === "refund");
      assert.equal(retries.length, 2);
      assert.ok(retries[0].idempotency_key);
      assert.deepEqual(retries[0], retries[1]);
      for (const { calls } of results.slice(SCENARIOS.length)) {
        assert.deepEqual(calls, [{ type: "get_order" }, { type: "escalate" }]);
      }
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test("Markdown is deterministic, uses engine hashes, and preserves JSON and text", async () => {
  const demo = await cli("demo", "--format", "markdown");
  assert.deepEqual(await cli("--format=markdown", "demo"), demo);
  assert.equal(demo.status, 0);
  clean(demo.text);
  assert.match(demo.text, /^## CrashDesk · PASS/);
  assert.match(demo.text, /Scenarios caught.*5\/5.*Prevented loss.*\$385/);
  assert.match(demo.text, /\| Scenario .*replay_hash \|/);
  for (const report of compareBots().guarded.results) {
    const line = demo.text.split("\n").find((row) => row.includes(report.scenario_id));
    assert.match(line, /\| FAIL \| PASS \|/);
    assert.ok(line.includes(report.replay_hash));
  }
  assert.deepEqual(await cli("demo", "--format", "text"), await cli("demo"));
  assert.deepEqual(JSON.parse((await cli("demo", "--format", "json")).text), compareBots());
});

test("Markdown reports the selected mode and propagates the CI exit code", async () => {
  const id = SCENARIOS[0].id;
  for (const mode of ["naive", "guarded"]) {
    const args = ["run", "--scenario", id, "--mode", mode, "--format", "markdown"];
    const result = await cli(...args);
    assert.deepEqual(await cli(...args), result);
    const naive = mode === "naive";
    assert.equal(result.status, naive ? 1 : 0);
    assert.match(result.text, naive ? /CrashDesk · FAIL[\s\S]*0\/1.*\$0/ : /CrashDesk · PASS[\s\S]*1\/1.*\$120/);
    assert.ok(result.text.includes((naive ? runNaiveBot : runGuardedBot)(id).replay_hash));
    clean(result.text);
  }
});

test("Markdown rejects credentialed URLs, remote output and malformed input without echoes", async () => {
  for (const base of [url, "https://example.test", "https://private-marker@example.test"]) {
    const result = await cli("demo", "--format", "markdown", "--base-url", base);
    assert.equal(result.status, 2);
    if (base.includes("@")) assert.match(result.text, /embedded credentials/);
    clean(result.text);
  }
  const scenario_id = SCENARIOS[0].id;
  for (const data of [{ scenario_id: url }, { scenario_id, trace: [{ type: secret }] },
    { scenario_id, trace: Array(31).fill({ type: "get_order" }) }, { scenario_id, data: secret.repeat(4000) }]) {
    const result = await replay(data, "markdown");
    assert.equal(result.status, 2);
    clean(result.text);
  }
  const result = await replay({ scenario_id, verdict: "PASS", replay_hash: secret, trace: [
    { type: "refund", amount_cents: 99999, idempotency_key: url, reason: secret },
  ] }, "markdown");
  assert.equal(result.status, 1);
  clean(result.text);
  assert.match(result.text, /CrashDesk · FAIL/);
});

test("workflow posts a read-only job summary without secrets or dependencies", () => {
  const workflow = readFileSync(join(root, ".github/workflows/crashdesk-example.yml"), "utf8").trim();
  assert.ok(workflow.split("\n").length <= 14);
  assert.match(workflow, /actions\/setup-node@[0-9a-f]{40}/);
  assert.match(workflow, /node-version: "20"/);
  assert.match(workflow, /on: pull_request\n/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /node cli\/crashdesk.mjs demo --format markdown >> "\$GITHUB_STEP_SUMMARY"/);
  assert.doesNotMatch(workflow, /secrets\.|pull_request_target|npm install|: write/);
});
