import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Load the real queue orchestration with small DB/provider stubs so the tests
// cover retry selection, delivery flushing, and provider circuit-breaking
// without requiring a live database or AI service.
const dir = await mkdtemp(join(tmpdir(), "article-queue-test-"));
const source = await readFile(new URL("../src/lib/news/article-queue.ts", import.meta.url), "utf8");
const deliverySource = await readFile(new URL("../src/lib/agent/index.ts", import.meta.url), "utf8");
const statePath = join(dir, "state.mjs");

await writeFile(statePath, `
export const state = {
  rows: [],
  analysisResults: {},
  analysisCalls: [],
  deliveryResults: [],
  deliveryCalls: 0,
};
`);
await writeFile(join(dir, "db-schema.mjs"), `
export const news = { id: "id", status: "status", analyzedAt: "analyzedAt", createdAt: "createdAt" };
`);
await writeFile(join(dir, "drizzle.mjs"), `
export const and = (...conditions) => ({ type: "and", conditions: conditions.filter(Boolean) });
export const asc = (column) => ({ type: "asc", column });
export const notInArray = (column, values) => ({ type: "notInArray", column, values });
export const sql = (strings, ...values) => ({ type: "sql", strings: [...strings], values });
`);
await writeFile(join(dir, "db.mjs"), `
import { state } from "./state.mjs";
const pending = new Set(["FETCHED", "READY_FOR_AI", "AI_PROCESSING", "FAILED"]);
function excludedIds(condition) {
  if (!condition) return [];
  if (condition.type === "notInArray") return condition.values;
  return (condition.conditions ?? []).flatMap(excludedIds);
}
export const db = {
  select() {
    let condition;
    let deferFailures = false;
    let prioritizeRecent = false;
    let ageWindowDays = 30;
    const query = {
      from() { return query; },
      where(value) { condition = value; return query; },
      orderBy(...orderings) {
        deferFailures = orderings.some((order) => order?.type === "sql" && order.strings?.join("").includes("'FAILED' THEN 1"));
        const ageWindowOrder = orderings.find((order) => order?.type === "sql" && order.strings?.join("").includes("make_interval(days =>"));
        prioritizeRecent = Boolean(ageWindowOrder);
        ageWindowDays = ageWindowOrder?.values?.find((value) => Number.isFinite(value)) ?? 30;
        return query;
      },
      async limit() {
        const excluded = new Set(excludedIds(condition));
        const candidates = state.rows.filter((item) => pending.has(item.status) && !item.analyzedAt && !excluded.has(item.id));
        candidates.sort((a, b) => {
          if (prioritizeRecent) {
            const cutoff = Date.now() - ageWindowDays * 24 * 60 * 60 * 1000;
            const aIsOld = new Date(a.createdAt).getTime() < cutoff;
            const bIsOld = new Date(b.createdAt).getTime() < cutoff;
            if (aIsOld !== bIsOld) return Number(aIsOld) - Number(bIsOld);
          }
          if (deferFailures) {
            const failureOrder = Number(a.status === "FAILED") - Number(b.status === "FAILED");
            if (failureOrder !== 0) return failureOrder;
          }
          return state.rows.indexOf(a) - state.rows.indexOf(b);
        });
        const row = candidates[0];
        return row ? [{ id: row.id, status: row.status }] : [];
      },
    };
    return query;
  },
};
`);
await writeFile(join(dir, "agent.mjs"), `
import { state } from "./state.mjs";
const empty = { enabled: true, destination: "bale", considered: 0, matched: 0, sent: 0, skippedDuplicates: 0, skippedReview: 0, failed: 0, items: [] };
export async function runAutoDeliveryPass() {
  const pass = state.deliveryResults[state.deliveryCalls] ?? {};
  state.deliveryCalls += 1;
  return { ...empty, ...pass, items: pass.items ?? [] };
}
`);
await writeFile(join(dir, "resolve-rule.mjs"), `export async function resolveAutoSendRule() { return { enabled: true }; }\n`);
await writeFile(join(dir, "rules.mjs"), `export function readAutoSendMaxAgeDays() { const value = Number.parseInt(process.env.AUTO_SEND_MAX_AGE_DAYS ?? "30", 10); return Number.isFinite(value) && value >= 0 ? value : 30; }\n`);
await writeFile(join(dir, "analysis-queue.mjs"), `
import { state } from "./state.mjs";
export async function analyzeSequentially(ids) {
  const id = ids[0];
  state.analysisCalls.push(id);
  const result = { id, code: null, message: null, detail: null, ...(state.analysisResults[id] ?? { ok: true }) };
  const row = state.rows.find((item) => item.id === id);
  if (row) {
    row.status = result.ok ? "READY_TO_SEND" : "FAILED";
    row.analyzedAt = result.ok ? new Date() : null;
  }
  return [result];
}
export async function applyTopicGate(ids) { return { pass: ids, skipped: [] }; }
export async function recoverStaleProcessing() { return 0; }
`);
await writeFile(join(dir, "queue-lock.mjs"), `export async function withArticleQueueLock(work) { return { acquired: true, value: await work() }; }\n`);

const replacements = new Map([
  ["@/db", pathToFileURL(join(dir, "db.mjs")).href],
  ["@/db/schema", pathToFileURL(join(dir, "db-schema.mjs")).href],
  ["@/lib/agent", pathToFileURL(join(dir, "agent.mjs")).href],
  ["@/lib/agent/resolve-rule", pathToFileURL(join(dir, "resolve-rule.mjs")).href],
  ["@/lib/agent/rules", pathToFileURL(join(dir, "rules.mjs")).href],
  ["./analysis-queue", pathToFileURL(join(dir, "analysis-queue.mjs")).href],
  ["./queue-lock", pathToFileURL(join(dir, "queue-lock.mjs")).href],
  ["drizzle-orm", pathToFileURL(join(dir, "drizzle.mjs")).href],
]);
let testSource = source;
for (const [specifier, url] of replacements) {
  testSource = testSource.replaceAll(`from "${specifier}"`, `from "${url}"`);
}
const queuePath = join(dir, "article-queue.ts");
await writeFile(queuePath, testSource);
const [{ drainArticleQueue }, { state }] = await Promise.all([
  import(pathToFileURL(queuePath).href),
  import(pathToFileURL(statePath).href),
]);

test.after(() => rm(dir, { recursive: true, force: true }));

test("retryable FAILED rows do not hold newer analyzed candidates behind the delivery-order guard", () => {
  const statuses = deliverySource.match(/const PENDING_QUEUE_STATUSES = \[([^\]]+)\] as const;/)?.[1];
  assert.ok(statuses, "delivery guard statuses should remain explicit");
  assert.doesNotMatch(statuses, /FAILED/, "only actively queued rows should block delivery");
  assert.ok(
    deliverySource.includes("older.created_at >= now() - make_interval(days => ${maxAgeDays}::int)"),
    "out-of-window archive rows must not block an eligible recent send",
  );
});

const noDelivery = { sent: 0, failed: 0, considered: 0, matched: 0 };
const delivered = { sent: 1, failed: 0, considered: 1, matched: 1 };
function reset({ rows, analysisResults, deliveryResults }) {
  state.rows = rows.map((row) => ({ createdAt: new Date(), analyzedAt: null, ...row }));
  state.analysisResults = analysisResults;
  state.analysisCalls = [];
  state.deliveryResults = deliveryResults;
  state.deliveryCalls = 0;
}

const drain = () => drainArticleQueue({ limit: 10, maxDurationMs: 10_000, rule: { enabled: true } });

test("an article-specific AI failure is reported, skipped for this pass, and does not block later analysis or delivery", async () => {
  reset({
    rows: [
      { id: "failed-first", status: "READY_FOR_AI" },
      { id: "ready-next", status: "READY_FOR_AI" },
    ],
    analysisResults: {
      "failed-first": { ok: false, code: "invalid_output", message: "Invalid response", detail: "bad JSON" },
      "ready-next": { ok: true },
    },
    deliveryResults: [noDelivery, noDelivery, delivered, noDelivery],
  });

  const result = await drain();

  assert.deepEqual(state.analysisCalls, ["failed-first", "ready-next"], "the retryable failure is not selected twice");
  assert.equal(result.selected, 2);
  assert.deepEqual(result.analyzed.map(({ id, ok }) => ({ id, ok })), [
    { id: "failed-first", ok: false },
    { id: "ready-next", ok: true },
  ]);
  assert.equal(result.blocked, null, "an article-specific failure is recorded but is not a queue-wide blocker");
  assert.equal(result.send.sent, 1, "the ready candidate is still delivered");
});

test("a provider-wide failure stops further AI requests but performs a final delivery flush", async () => {
  reset({
    rows: [
      { id: "provider-failure", status: "READY_FOR_AI" },
      { id: "leave-for-next-pass", status: "READY_FOR_AI" },
    ],
    analysisResults: {
      "provider-failure": { ok: false, code: "http_error", message: "Provider returned HTTP 503", detail: "temporarily unavailable" },
      "leave-for-next-pass": { ok: true },
    },
    deliveryResults: [noDelivery, delivered, noDelivery],
  });

  const result = await drain();

  assert.deepEqual(state.analysisCalls, ["provider-failure"], "do not spend more requests while the provider is unavailable");
  assert.equal(result.analyzed[0]?.ok, false);
  assert.match(result.blocked ?? "", /HTTP 503/);
  assert.equal(result.send.sent, 1, "already-ready candidates still get a send pass after the AI failure");
  assert.equal(state.deliveryCalls, 3, "the queue flushes delivery, then exits instead of re-analyzing");
});

test("pre-existing FAILED rows are retried after pending articles, preserving progress across passes", async () => {
  reset({
    rows: [
      { id: "previously-failed", status: "FAILED" },
      { id: "pending-article", status: "READY_FOR_AI" },
    ],
    analysisResults: {
      "previously-failed": { ok: false, code: "invalid_output", message: "Still malformed" },
      "pending-article": { ok: true },
    },
    deliveryResults: [noDelivery, delivered, noDelivery],
  });

  const result = await drainArticleQueue({ limit: 1, maxDurationMs: 10_000, rule: { enabled: true } });

  assert.deepEqual(state.analysisCalls, ["pending-article"], "a prior failure cannot consume the entire next batch");
  assert.equal(result.analyzed[0]?.ok, true);
  assert.equal(result.send.sent, 1);
});

test("send-window articles are analyzed and published before an older archival backlog", async () => {
  const previousAgeWindow = process.env.AUTO_SEND_MAX_AGE_DAYS;
  process.env.AUTO_SEND_MAX_AGE_DAYS = "30";
  try {
    reset({
      rows: [
        { id: "archive-45-days-old", status: "READY_FOR_AI", createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000) },
        { id: "fresh-2-days-old", status: "READY_FOR_AI", createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) },
      ],
      analysisResults: {},
      deliveryResults: [noDelivery, delivered, noDelivery],
    });

    const result = await drainArticleQueue({ limit: 1, maxDurationMs: 10_000, rule: { enabled: true } });

    assert.deepEqual(state.analysisCalls, ["fresh-2-days-old"]);
    assert.equal(result.analyzed[0]?.ok, true);
    assert.equal(result.send.sent, 1, "the recent article is flushed to delivery in the same queue pass");
  } finally {
    if (previousAgeWindow === undefined) delete process.env.AUTO_SEND_MAX_AGE_DAYS;
    else process.env.AUTO_SEND_MAX_AGE_DAYS = previousAgeWindow;
  }
});
