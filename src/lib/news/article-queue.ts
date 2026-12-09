/** One ordered automatic article queue shared by cron and manual batch actions. */
import { db } from "@/db";
import { news } from "@/db/schema";
import { runAutoDeliveryPass, type AutoPassResult } from "@/lib/agent";
import { resolveAutoSendRule } from "@/lib/agent/resolve-rule";
import { readAutoSendMaxAgeDays, type AutoSendRule } from "@/lib/agent/rules";
import { and, asc, notInArray, sql } from "drizzle-orm";
import { analyzeSequentially, applyTopicGate, recoverStaleProcessing, type QueuedAnalysisResult } from "./analysis-queue";
import { withArticleQueueLock } from "./queue-lock";

export type ArticleQueueResult = {
  busy: boolean;
  selected: number;
  skipped: string[];
  analyzed: QueuedAnalysisResult[];
  send: AutoPassResult;
  blocked: string | null;
};

/**
 * Serialize automatic workers across app instances. Within the automatic
 * publishing age window, the queue attempts older articles first; older archive
 * rows stay behind that sendable work so they cannot consume every run's
 * analysis budget while being ineligible for automatic delivery. A failed row
 * is skipped for this pass, so it cannot prevent later work or delivery of
 * already-analyzed stories. Failed rows remain retryable on the next pass.
 * Limits bound each request, not the persistent queue. Manual individual
 * actions remain explicit operator overrides.
 *
 * Delivery only waits for older rows that are both in the automatic send window
 * and actively being worked on (see `queueBlockerSubquery` in
 * src/lib/agent/index.ts). An out-of-window archive row must not keep a fresh,
 * qualifying story from reaching the channel.
 */
function shouldPauseForProviderFailure(analysis: QueuedAnalysisResult): boolean {
  const code = analysis.code ?? "";
  if (["missing_key", "quota_exhausted", "timeout", "network_error"].includes(code)) return true;

  // These errors affect the provider/model for the whole pass, not just this
  // article. Stop spending requests, but still flush deliveries for analyses
  // that already succeeded.
  const detail = `${analysis.message ?? ""} ${analysis.detail ?? ""}`;
  return /\bHTTP\s+(?:401|402|403|404|408|429|5\d{2})\b/i.test(detail) ||
    /high demand|temporarily unavailable|quota exhausted|rate limit|invalid api key|unauthorized/i.test(detail);
}

export async function drainArticleQueue(options: {
  limit: number;
  maxDurationMs: number;
  rule?: AutoSendRule;
}): Promise<ArticleQueueResult> {
  const emptySend: AutoPassResult = {
    enabled: false, destination: "", considered: 0, matched: 0, sent: 0,
    skippedDuplicates: 0, skippedReview: 0, failed: 0, items: [],
  };
  const empty: ArticleQueueResult = { busy: false, selected: 0, skipped: [], analyzed: [], send: emptySend, blocked: null };
  const locked = await withArticleQueueLock(async () => {
    const result: ArticleQueueResult = { ...empty, send: { ...emptySend, items: [] } };
    const rule = options.rule ?? await resolveAutoSendRule();
    const maxAgeDays = readAutoSendMaxAgeDays();
    const started = Date.now();
    const failedIdsForThisPass = new Set<string>();
    let flushOnlyAfterProviderFailure = false;
    await recoverStaleProcessing();

    while (Date.now() - started < options.maxDurationMs) {
      // Flush older analyzed papers before selecting the next arrival, so the
      // channel catches up on the backlog head first.
      const pass = await runAutoDeliveryPass({ rule, queueLockHeld: true });
      result.send.enabled = pass.enabled;
      result.send.destination = pass.destination;
      result.send.considered += pass.considered;
      result.send.matched += pass.matched;
      result.send.sent += pass.sent;
      result.send.skippedDuplicates += pass.skippedDuplicates;
      result.send.skippedReview += pass.skippedReview;
      result.send.failed += pass.failed;
      result.send.items.push(...pass.items);
      if (pass.failed > 0) {
        result.blocked = pass.items.find((item) => item.errors?.length)?.errors?.join(" | ") ?? "ارسال مقاله ناموفق بود";
        break;
      }
      if (pass.sent > 0) continue;
      // After a provider-wide outage, do one final send flush above, then leave
      // the remaining analyses for the next queue pass instead of hammering
      // an overloaded model repeatedly.
      if (flushOnlyAfterProviderFailure) break;
      if (result.selected >= options.limit || Date.now() - started >= options.maxDurationMs) break;

      const [next] = await db.select({ id: news.id, status: news.status }).from(news)
        .where(and(
          sql`${news.analyzedAt} IS NULL AND ${news.status} IN ('FETCHED', 'READY_FOR_AI', 'AI_PROCESSING', 'FAILED')`,
          failedIdsForThisPass.size > 0 ? notInArray(news.id, [...failedIdsForThisPass]) : undefined,
        ))
        // Within each age-window bucket, try untouched/in-flight rows before
        // retryable failures so one bad article cannot consume every pass.
        // FIFO remains stable among rows with the same freshness/failure class.
        .orderBy(
          ...(maxAgeDays > 0
            ? [sql`CASE WHEN ${news.createdAt} >= now() - make_interval(days => ${maxAgeDays}::int) THEN 0 ELSE 1 END`]
            : []),
          sql`CASE WHEN ${news.status} = 'FAILED' THEN 1 ELSE 0 END`,
          asc(news.createdAt),
          asc(news.id),
        )
        .limit(1);
      if (!next) break;
      if (next.status === "AI_PROCESSING") {
        result.blocked = "مقالهٔ قدیمی‌تر در حال تحلیل است؛ صف منتظر پایان آن می‌ماند.";
        break;
      }
      result.selected += 1;
      const gated = await applyTopicGate([next.id]);
      if (gated.skipped.length) {
        result.skipped.push(next.id);
        continue;
      }
      if (!gated.pass.length) {
        result.blocked = "مقالهٔ ابتدای صف در دسترس نیست؛ تلاش بعدی آن را بررسی می‌کند.";
        break;
      }
      const [analysis] = await analyzeSequentially([next.id], { concurrency: 1, maxDurationMs: options.maxDurationMs });
      if (!analysis) break;
      result.analyzed.push(analysis);
      if (!analysis.ok) {
        const failure = `${analysis.message ?? analysis.code ?? "تحلیل ناموفق بود"}${analysis.detail ? ` (${analysis.detail.slice(0, 160)})` : ""}`;
        // Leave the article retryable for the next pass, but do not select it
        // again in this request. Article-specific failures can be skipped while
        // the rest of the batch is processed. Provider-wide failures stop new
        // AI calls, then loop once more to flush any already-analyzed candidates.
        failedIdsForThisPass.add(analysis.id);
        if (shouldPauseForProviderFailure(analysis)) {
          result.blocked = failure;
          flushOnlyAfterProviderFailure = true;
        }
      }
    }
    return result;
  });
  return locked.acquired ? locked.value : { ...empty, busy: true, blocked: "پردازش صف دیگری در حال اجرا است." };
}
