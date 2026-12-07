/** One ordered automatic article queue shared by cron and manual batch actions. */
import { db } from "@/db";
import { news } from "@/db/schema";
import { runAutoDeliveryPass, type AutoPassResult } from "@/lib/agent";
import { resolveAutoSendRule } from "@/lib/agent/resolve-rule";
import type { AutoSendRule } from "@/lib/agent/rules";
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
 * Serialize automatic workers across app instances. The queue attempts older
 * articles first, then skips a failed article for this pass so it cannot
 * prevent later work or delivery of already-analyzed stories. Failed articles
 * remain retryable on the next queue pass. Limits bound each request, not the
 * persistent queue. Manual individual actions remain explicit operator overrides.
 *
 * Note: this strict order applies to *analysis*. Delivery only waits for older
 * rows the queue is actively working on (see `queueBlockerSubquery` in
 * src/lib/agent/index.ts), because an unbounded wait turns one stuck head row
 * into a permanently silent channel: analyzed-and-qualifying news would never
 * be sent while any older article is still unanalyzed.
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
        // Try untouched/in-flight rows before retryable failures. This keeps a
        // repeated bad article from consuming the entire limit on every pass,
        // while preserving FIFO order among all non-failed rows.
        .orderBy(sql`CASE WHEN ${news.status} = 'FAILED' THEN 1 ELSE 0 END`, asc(news.createdAt), asc(news.id)).limit(1);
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
