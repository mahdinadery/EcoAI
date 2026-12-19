/**
 * Scheduled automatic publishing — the full pass (SERVER-SIDE ONLY).
 *
 *   fetch due feeds → analyze pending articles → send matching ones (Bale)
 *
 * Triggered by the external scheduler (`POST /api/agent/scheduler/tick`, called
 * by GitHub Actions every few minutes) only when a configured local time slot
 * is due, or manually from the dashboard. The pass is idempotent at the
 * delivery layer: `sendNewsDelivery` refuses to send an article twice to the
 * same destination, and `lastRunSlot` prevents the same slot from running again.
 */

import { db } from "@/db";
import { explainAutoSendSkip } from "@/lib/agent";
import { agentSchedules, deliveries, news, type NewsRow } from "@/db/schema";
import { getActiveAiConfig, readActiveOperationalSettings } from "@/lib/ai/config-service";
import { synthesizeBulletinBrief } from "@/lib/ai/bulletin-brief";
import { sendBulletinDelivery } from "@/lib/delivery";
import { buildBulletinMessage, resolveBulletinSettings, MAX_BULLETIN_ITEMS, pickBulletinItems } from "@/lib/delivery/bulletin";
import { bulletinProvenance } from "@/lib/news/provenance";
import { bulletinLookbackDays } from "./schedule";
import { diagnoseDbError } from "@/lib/admin/db-errors";
import { expandTargets } from "@/lib/delivery/types";
import { drainArticleQueue, type ArticleQueueResult } from "@/lib/news/article-queue";
import { deriveGapQueries, buildSearchUrl, MAX_GAP_QUERIES } from "@/lib/news/gap-search";
import { fetchFeed, type NormalizedNews } from "@/lib/news/rss";
import { ingestAllActiveSources, ingestSearchItems } from "@/lib/news/source-ingest";
import { and, asc, desc, eq, gte, inArray, isNotNull, notExists, or, sql } from "drizzle-orm";
import { summarizeBulletinOutcomes, type BulletinDestinationOutcome } from "./bulletin-result";
import { evaluateArticle, type AutoSendRule } from "./rules";
import { applyActiveSendFloors } from "./resolve-rule";
import type {
  AgentRunSummary,
  AgentScheduleConfig,
  ScheduleAnalysisSummary,
  ScheduleBulletinSummary,
  ScheduleGapSummary,
  ScheduleIngestSummary,
  ScheduleSendSummary,
} from "./schedule";
import { markBulletinSent, markGapSearchRun } from "./schedule-store";

/** Root-cause-first, secret-free text (drizzle hides the real error in `cause`). */
function errorText(error: unknown): string {
  return diagnoseDbError(error).detail.slice(0, 300);
}

/** The schedule's own policy — independent from the post-analysis auto-send rule. */
export function scheduleToRule(config: AgentScheduleConfig): AutoSendRule {
  return {
    enabled: true,
    destination: config.destination,
    minImportance: config.minImportance,
    minRelevance: config.minRelevance,
    minNovelty: config.minNovelty,
    requireAiRecommendation: config.requireAiRecommendation,
    categories: null,
    maxItemsPerPass: config.maxSend,
  };
}

/**
 * Analyzed articles that were never successfully sent to this pass's
 * destination(s), newest first. Already-delivered articles are excluded at the
 * SQL level so the batch is not wasted re-checking them.
 *
 * Multi-source rule («یک خبر انتخاب شود»): same-event copies (shared
 * similarity key) collapse to ONE representative — the highest-importance
 * copy — and an event whose ANY copy was already delivered is skipped entirely
 * (the channel must never receive the same story twice).
 */
export async function selectSendCandidates(
  config: Pick<AgentScheduleConfig, "destination" | "maxSend">,
): Promise<string[]> {
  const targets = expandTargets(config.destination);
  const candidateLimit = Math.max(config.maxSend, 25);

  // Unlike breaking wire news, every research / analytical paper URL is a
  // distinct work — never drop papers just because their 4 longest title words
  // overlap (`artificial_intelligence_productivity_...`), and prioritize
  // `READY_TO_SEND` / high-score papers ahead of rejected ones.
  const rows = await db
    .select({
      id: news.id,
    })
    .from(news)
    .where(
      and(
        isNotNull(news.analyzedAt),
        sql`coalesce(${news.summary}, '') <> ''`,
        sql`${news.status} NOT IN ('DUPLICATE', 'SKIPPED_OFFTOPIC')`,
        or(...targets.map((destination) =>
          notExists(
            db.select({ one: sql`1` }).from(deliveries).where(and(
              eq(deliveries.newsId, news.id),
              eq(deliveries.status, "sent"),
              eq(deliveries.destination, destination),
            )),
          ),
        )),
      ),
    )
    .orderBy(asc(news.createdAt), asc(news.id))
    .limit(candidateLimit);

  return rows.map((row) => row.id);
}

/**
 * How many entries the digest may hold. Defaults to 5 but follows the operator's
 * `bulletin.maxItems`, so a weekly issue can legitimately carry eight or ten
 * items without anyone having to touch code.
 */
export async function digestItemCap(): Promise<number> {
  const aiConfig = await getActiveAiConfig();
  return resolveBulletinSettings(aiConfig.decisionRules.bulletin).maxItems;
}

/**
 * Rule-matching, never-delivered articles ranked for the digest.
 * Research papers are NOT restricted to today's calendar date (`publishedAt = today`).
 *
 * `bulletinDays` adds a window (see `bulletinLookbackDays`): a weekly issue reads
 * the last seven days and nothing older, so an unread backlog from last month
 * cannot dilute "this week's news".
 */
async function selectBulletinCandidates(config: AgentScheduleConfig): Promise<NewsRow[]> {
  const rule = await applyActiveSendFloors(scheduleToRule(config));
  const windowDays = bulletinLookbackDays(config.bulletinDays);
  const since = windowDays > 0 ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000) : null;
  const rows = await db
    .select()
    .from(news)
    .where(
      and(
        isNotNull(news.analyzedAt),
        sql`coalesce(${news.summary}, '') <> ''`,
        sql`${news.status} NOT IN ('DUPLICATE', 'SKIPPED_OFFTOPIC')`,
        // Weekly cadence: only the covered period, never the whole archive.
        since ? sql`coalesce(${news.publishedAt}, ${news.createdAt}) >= ${since}` : undefined,
        notExists(
          db
            .select({ one: sql`1` })
            .from(deliveries)
            .where(
              and(
                eq(deliveries.newsId, news.id),
                eq(deliveries.status, "sent"),
                inArray(deliveries.destination, expandTargets(config.destination)),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(sql`coalesce(${news.publishedAt}, ${news.createdAt})`))
    .limit(100);
  const matching = rows.filter(
    (row) =>
      evaluateArticle(row, rule).matches ||
      (row.shouldSend === true && (row.importanceScore ?? 0) >= 50 && (row.relevanceScore ?? 0) >= 50),
  );
  return pickBulletinItems(matching, Math.max(MAX_BULLETIN_ITEMS, await digestItemCap()));
}

/** "both" mode: items already sent to the destination since the last bulletin. */
async function selectRecapItems(config: AgentScheduleConfig): Promise<NewsRow[]> {
  const targets = expandTargets(config.destination);
  const [row] = await db
    .select({ at: agentSchedules.lastBulletinAt })
    .from(agentSchedules)
    .orderBy(asc(agentSchedules.createdAt))
    .limit(1);
  // First recap ever => last day.
  const since = row?.at ?? new Date(Date.now() - 24 * 60 * 60 * 1000);

  const sentRows = await db
    .select({ id: deliveries.newsId })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.status, "sent"),
        inArray(deliveries.destination, targets),
        gte(deliveries.sentAt, since),
      ),
    )
    .orderBy(desc(deliveries.sentAt))
    .limit(1000);

  const ids = [...new Set(sentRows.map((entry) => entry.id))];
  if (ids.length === 0) return [];
  const rows = await db.select().from(news).where(inArray(news.id, ids));
  const qualifying = rows.filter(
    (item) =>
      evaluateArticle(item, scheduleToRule(config)).matches ||
      (item.shouldSend === true && (item.importanceScore ?? 0) >= 50 && (item.relevanceScore ?? 0) >= 50),
  );
  return pickBulletinItems(qualifying, Math.max(MAX_BULLETIN_ITEMS, await digestItemCap()));
}

/** Builds the digest (AI intro + minimal columns) and sends it as ONE message. */
async function sendBulletin(
  config: AgentScheduleConfig,
  items: NewsRow[],
  options: { recordRows: boolean; recordIds?: string[]; trigger: "schedule" | "manual" },
): Promise<ScheduleBulletinSummary> {
  const aiConfig = await getActiveAiConfig();
  const bulletin = resolveBulletinSettings(aiConfig.decisionRules.bulletin);
  items = items.slice(0, bulletin.maxItems);
  // Batch lookup of other outlets carrying each corroborated item's event —
  // the digest lists them under the chosen story.
  const sourceNamesByKey = new Map<string, string[]>();
  const keys = [...new Set(items.map((item) => (item.similarityKey ?? "").trim()).filter(Boolean))];
  if (keys.length > 0) {
    try {
      const siblingRows = await db
        .select({ key: news.similarityKey, source: news.source })
        .from(news)
        .where(
          and(
            inArray(news.similarityKey, keys),
            gte(news.createdAt, new Date(Date.now() - 72 * 60 * 60 * 1000)),
          ),
        )
        .limit(40);
      for (const row of siblingRows) {
        if (!row.key) continue;
        const list = sourceNamesByKey.get(row.key) ?? [];
        if (!list.includes(row.source)) list.push(row.source);
        sourceNamesByKey.set(row.key, list);
      }
    } catch {
      // Best-effort: the badge alone still marks the item as corroborated.
    }
  }

  const intro = await synthesizeBulletinBrief(
    items.map((item) => ({
      title: item.translatedTitle?.trim() ? `${item.translatedTitle} (${item.title})` : item.title,
      oneLiner: item.summary,
      whyItMatters: item.whyItMatters,
    })),
    { model: aiConfig.model, enabled: bulletin.aiIntro, introPrompt: bulletin.introPrompt, maxTokens: bulletin.introMaxTokens },
  );

  const windowDays = bulletinLookbackDays(config.bulletinDays);
  // Authors' institutions are not in the feed: one best-effort OpenAlex lookup per
  // selected item, bounded by its own wall-clock budget so a slow API costs a
  // missing line, never a missed publishing window.
  const provenance = await bulletinProvenance(items, bulletin.showAffiliations);
  const text = buildBulletinMessage({
    // A weekly issue labels its header with the covered range («۸ آبان تا ۱۴ آبان»)
    // instead of a single date, so nobody mistakes it for the daily bulletin.
    windowStart: windowDays > 0 ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000) : null,
    settings: bulletin,
    intro,
    items: items.map((item) => ({
      id: item.id,
      title: item.title,
      translatedTitle: item.translatedTitle,
      oneLiner: item.summary,
      whyItMatters: item.whyItMatters,
      hashtags: item.hashtags,
      url: item.url,
      importanceScore: item.importanceScore,
      publishedAt: item.publishedAt,
      corroborated: (item.corroborationCount ?? 0) >= 2,
      corroborationSources: ((sourceNamesByKey.get((item.similarityKey ?? "").trim()) ?? []) as string[]).filter(
        (source) => source !== item.source,
      ),
      entityTags: item.entityTags ?? [],
      // Provenance under the headline: the registered feed is who published it.
      publisher: item.source,
      author: item.author,
      affiliations: provenance.get(item.id)?.institutions ?? [],
      venue: provenance.get(item.id)?.venue ?? null,
    })),
    generatedAt: new Date(),
    timezone: config.timezone,
  });

  const result = await sendBulletinDelivery({
    text,
    // Ledger rows only for the never-delivered subset (recap items already
    // carry their own rows from the per-item sends).
    newsIds: options.recordIds ? options.recordIds.filter(id => items.some(item => item.id === id)) : items.map((item) => item.id),
    target: config.destination,
    trigger: options.trigger === "schedule" ? "auto" : "manual",
    recordRows: options.recordRows,
    diagnosticNewsId: items[0]?.id,
  });

  const destinations = result.results.map((entry) => ({
    destination: entry.destination,
    sent: entry.ok,
    reason: entry.ok ? null : "delivery_failed",
    ...(entry.errorMessage ? { detail: entry.errorMessage } : {}),
  }));
  if (!result.ok) {
    return { attempted: true, sent: false, itemCount: items.length, reason: "delivery_failed", destinations };
  }

  return { attempted: true, sent: true, itemCount: items.length, reason: null, destinations };
}

/**
 * Bulletin pass: pick qualifying items (or recap what was sent), fall back to a
 * coverage-gap search when the channel would otherwise be silent, then send one
 * digest message. `publishMode: "both"` uses the recap selection.
 */
async function runBulletinPhase(
  config: AgentScheduleConfig,
  trigger: "schedule" | "manual",
): Promise<{ summary: ScheduleBulletinSummary; gapSearch?: ScheduleGapSummary | null }> {
  if (config.publishMode === "both") {
    // "both": the digest wraps up what the singles already sent. When the
    // recap window is empty (nothing single-sent since the last digest), fall
    // back to never-delivered qualifying items so the digest still goes out —
    // silently skipping here is what made «بولتن» look broken in practice.
    const recaps = await selectRecapItems(config);
    const fresh = await selectBulletinCandidates(config);
    const uniqueById = [...new Map([...recaps, ...fresh].map((item) => [item.id, item])).values()];
    const combined = pickBulletinItems(uniqueById, Math.max(MAX_BULLETIN_ITEMS, await digestItemCap()));
    if (combined.length > 0) {
      return { summary: await sendBulletin(config, combined, { recordRows: true, recordIds: fresh.map(item => item.id), trigger }) };
    }
    return { summary: { attempted: true, sent: false, itemCount: 0, reason: "nothing_new" } };
  }

  // "bulletin" mode — or a manual digest run from any mode.
  let items = await selectBulletinCandidates(config);
  let gapSearch: ScheduleGapSummary | null = null;

  if (items.length === 0 && config.gapSearchEnabled) {
    // Nothing qualifying: search the coverage gaps NOW so the digest is not
    // silently skipped (analyze only — delivery is the digest's job).
    gapSearch = await runGapSearchPhase(config, 0, false);
    if (gapSearch.ran) items = await selectBulletinCandidates(config);
  }

  if (items.length === 0) {
    // In bulletin-only mode do not replay yesterday's already-sent bulletin
    // as if it contained new articles. Recaps belong to publishMode 'both'.
    return {
      summary: { attempted: true, sent: false, itemCount: 0, reason: "no_qualifying_items" },
      gapSearch,
    };
  }

  return {
    summary: await sendBulletin(config, items, {
      recordRows: true,
      recordIds: items.map((item) => item.id),
      trigger,
    }),
    gapSearch,
  };
}

/** Gap-search runs at most this often (the operator's target cadence is ~30min). */
const GAP_SEARCH_COOLDOWN_MS = 3 * 60 * 60 * 1000;

/** Upper bound of gap items stored/analyzed per run. */
const GAP_SEARCH_MAX_ITEMS = 5;

/**
 * Coverage-gap search phase (roadmap Phase 1 #2). Runs ONLY when the pass sent
 * nothing, so it can never crowd out real coverage. Best-effort by design:
 * failures are summarized, never thrown at the pass.
 */
async function runGapSearchPhase(
  config: AgentScheduleConfig,
  alreadySent: number,
  /** false = ingest+analyze only (bulletin mode holds delivery for the digest). */
  deliver: boolean,
): Promise<ScheduleGapSummary> {
  const base: ScheduleGapSummary = {
    ran: false,
    reason: null,
    queries: [],
    found: 0,
    analyzed: 0,
    sent: 0,
  };

  if (alreadySent > 0) return { ...base, reason: "already_sent" };

  try {
    // Cooldown against the singleton row, so back-to-back manual runs don't
    // hammer the search provider.
    const [row] = await db
      .select({ at: agentSchedules.lastGapSearchAt })
      .from(agentSchedules)
      .orderBy(asc(agentSchedules.createdAt))
      .limit(1);
    const lastAt = row?.at ? new Date(row.at).getTime() : 0;
    if (lastAt > 0 && Date.now() - lastAt < GAP_SEARCH_COOLDOWN_MS) {
      return { ...base, reason: "cooldown" };
    }

    const settings = await readActiveOperationalSettings();
    const coverageKeywords =
      settings?.topicFilter?.topics
        ?.filter((topic) => topic.enabled)
        .flatMap((topic) => topic.keywords) ?? [];
    const queries = deriveGapQueries(coverageKeywords, config.gapSearchQueries, MAX_GAP_QUERIES);
    if (queries.length === 0) return { ...base, reason: "no_queries" };

    const template = process.env.NEWS_SEARCH_URL_TEMPLATE?.trim() || null;
    const collected: NormalizedNews[] = [];
    let successfulFetches = 0;

    for (const query of queries) {
      try {
        const result = await fetchFeed(buildSearchUrl(query, template));
        if (result.ok) {
          successfulFetches += 1;
          collected.push(...result.items);
        }
      } catch {
        // One broken provider response must not stop the other queries.
      }
    }

    if (successfulFetches === 0) {
      await markGapSearchRun();
      return { ...base, reason: "all_fetches_failed", queries };
    }

    const limited = collected.slice(0, GAP_SEARCH_MAX_ITEMS);
    const report = await ingestSearchItems(limited, "جست‌وجوی هدفمند");

    let analyzed = 0;
    let analysisFailed = 0;
    let analysisErrors: string[] = [];
    let sent = 0;
    if (report.newArticleIds.length > 0) {
      // Search results join the same FIFO queue; they do not jump older papers.
      const queue = await drainArticleQueue({
        limit: GAP_SEARCH_MAX_ITEMS,
        maxDurationMs: 20_000,
        rule: { ...scheduleToRule(config), enabled: deliver },
      });
      const failed = queue.analyzed.filter((item) => !item.ok);
      analyzed = queue.analyzed.filter((item) => item.ok).length;
      analysisFailed = failed.length;
      analysisErrors = failed.slice(0, 3).map((item) =>
        `${item.message ?? item.code ?? "تحلیل ناموفق بود"}${item.detail ? ` (${item.detail.slice(0, 160)})` : ""}`,
      );
      if (queue.blocked && !analysisErrors.some((detail) => detail.includes(queue.blocked!))) {
        analysisErrors.push(`صف مقالات: ${queue.blocked}`);
      }
      sent = queue.send.sent;
    }

    await markGapSearchRun();
    return {
      ran: true,
      reason: null,
      ...(analysisFailed > 0 ? { analysisFailed } : {}),
      ...(analysisErrors.length > 0 ? { errors: analysisErrors } : {}),
      queries,
      found: report.itemsFound,
      analyzed,
      sent,
    };
  } catch (error) {
    return { ...base, reason: "all_fetches_failed", detail: errorText(error) };
  }
}

let activeRun = false;

/** True while a pass is running in this server instance (overlap guard). */
export function isScheduledRunInProgress(): boolean {
  return activeRun;
}

/** Fetch → analyze → send. Never throws; every failure lands in `errors`. */
export async function runScheduledPass(args: {
  config: AgentScheduleConfig;
  trigger: "schedule" | "manual";
  slotKey?: string | null;
  /** "bulletin" builds/sends the digest instead of per-item messages. */
  passKind?: "regular" | "bulletin";
}): Promise<AgentRunSummary> {
  activeRun = true;
  try {
    return await executeScheduledPass(args);
  } finally {
    activeRun = false;
  }
}

async function executeScheduledPass(args: {
  config: AgentScheduleConfig;
  trigger: "schedule" | "manual";
  slotKey?: string | null;
  passKind?: "regular" | "bulletin";
}): Promise<AgentRunSummary> {
  const startedAt = new Date();
  const errors: string[] = [];

  let ingest: ScheduleIngestSummary | null = null;
  let analysis: ScheduleAnalysisSummary | null = null;
  let send: ScheduleSendSummary | null = null;
  let queue: ArticleQueueResult | null = null;
  let scheduledRule: AutoSendRule | null = null;

  // Bulletin delivery must not wait for long feed fetches and AI jobs. Regular
  // slots (or the ingest cron) populate the analyzed backlog independently.
  if (args.passKind !== "bulletin") {
    // 1) Fetch every active source (scheduled runs ignore per-source intervals).
    try {
      const result = await ingestAllActiveSources();
      if (result.ok) {
        ingest = {
          attempted: true,
          sources: result.bySource?.length ?? 1,
          created: result.stored,
          duplicates: result.duplicates,
          failed: 0,
        };
      } else {
        ingest = { attempted: true, sources: 0, created: 0, duplicates: 0, failed: 1, detail: result.message };
        errors.push(`دریافت اخبار: ${result.message}`);
      }
    } catch (error) {
      const detail = errorText(error);
      ingest = { attempted: true, sources: 0, created: 0, duplicates: 0, failed: 1, detail };
      errors.push(`دریافت اخبار: ${detail}`);
    }

    // 2) The shared FIFO worker analyzes and sends in arrival order.
    try {
      scheduledRule = await applyActiveSendFloors(scheduleToRule(args.config));
      queue = await drainArticleQueue({
        limit: args.config.maxAnalyze,
        maxDurationMs: 34_000,
        rule: scheduledRule,
      });
      const failedAnalyses = queue.analyzed.filter((item) => !item.ok);
      analysis = {
        selected: queue.selected,
        analyzed: queue.analyzed.filter((item) => item.ok).length,
        failed: failedAnalyses.length,
        skippedOfftopic: queue.skipped.length,
      };
      for (const failure of failedAnalyses.slice(0, 3)) {
        errors.push(`تحلیل خبر: ${failure.message ?? failure.code ?? "ناموفق"}${failure.detail ? ` (${failure.detail.slice(0, 160)})` : ""}`);
      }
      const blockedReason = queue.blocked;
      if (blockedReason && !errors.some((detail) => detail.includes(blockedReason))) {
        errors.push(`صف مقالات: ${blockedReason}`);
      }
    } catch (error) {
      analysis = { selected: 0, analyzed: 0, failed: 0, skippedOfftopic: 0 };
      errors.push(`صف مقالات: ${errorText(error)}`);
    }
  }

  // 3) Delivery — per-item messages, or held for the digest, depending on the
  //    pass kind and the configured publish mode.
  let gapSearch: ScheduleGapSummary | null = null;
  let bulletin: ScheduleBulletinSummary | null = null;

  if (args.passKind === "bulletin") {
    // Digest pass: pack qualifying papers (or recap recently sent ones) into one digest.
    try {
      // Select independently per destination. A local success must not make
      // an article disappear from Bale's queue (or cause local resends while
      // retrying Bale on a later run).
      const targets = expandTargets(args.config.destination).sort((a, b) => (a === "bale" ? -1 : b === "bale" ? 1 : 0));
      const outcomes: Array<BulletinDestinationOutcome & { gapSearch?: ScheduleGapSummary | null }> = [];
      for (const destination of targets) {
        const outcome = await runBulletinPhase(
          { ...args.config, destination, gapSearchEnabled: destination === targets[0] && args.config.gapSearchEnabled },
          args.trigger,
        );
        outcomes.push({ destination, ...outcome });
        if (outcome.gapSearch) gapSearch = outcome.gapSearch;
        if (outcome.summary.reason === "delivery_failed") {
          // Avoid producing a misleading local success (or resending recaps)
          // when Bale failed. A timeout can be ambiguous, so do not retry here.
          for (const remaining of targets.slice(outcomes.length)) {
            outcomes.push({ destination: remaining, summary: { attempted: false, sent: false, itemCount: 0, reason: "not_attempted" } });
          }
          break;
        }
      }
      bulletin = summarizeBulletinOutcomes(outcomes);
      for (const destination of bulletin.destinations ?? []) {
        if (destination.reason === "delivery_failed") {
          errors.push(`بولتن ${destination.destination}: ${destination.detail ?? "ارسال ناموفق بود"}`);
        }
      }
      if (bulletin.sent) await markBulletinSent();
    } catch (error) {
      bulletin = { attempted: true, sent: false, itemCount: 0, reason: "delivery_failed" };
      errors.push(`بولتن: ${errorText(error)}`);
    }
  } else {
    // Individual deliveries were processed by the same FIFO worker above.
    const result = queue?.send;
    const rejected = (result?.items ?? [])
      .filter((item) => item.outcome === "not_matched" || item.outcome === "skipped_review")
      .slice(0, 5)
      .map((item) => ({ title: item.title, reasons: item.reasons ?? [] }));

    // The SQL candidate loader deliberately filters by age, scores, review
    // state and prior deliveries. Explain those exclusions for articles just
    // analyzed in this pass too, otherwise an empty `considered=0` looks like
    // the sender never ran and the rejection list stays blank.
    if (result?.sent === 0 && queue && scheduledRule && rejected.length < 5) {
      const alreadyReported = new Set((result.items ?? []).map((item) => item.id));
      for (const analyzed of queue.analyzed) {
        if (!analyzed.ok || alreadyReported.has(analyzed.id) || rejected.length >= 5) continue;
        const skip = await explainAutoSendSkip(analyzed.id, scheduledRule);
        if (!skip) continue;
        rejected.push({ title: skip.title, reasons: skip.reasons?.length ? skip.reasons : [skip.code] });
        alreadyReported.add(analyzed.id);
      }
    }

    send = {
      enabled: result?.enabled ?? true,
      destination: result?.destination || args.config.destination,
      considered: result?.considered ?? 0,
      matched: result?.matched ?? 0,
      sent: result?.sent ?? 0,
      skippedDuplicates: result?.skippedDuplicates ?? 0,
      skippedReview: result?.skippedReview ?? 0,
      failed: result?.failed ?? 0,
      rejected,
    };

    // 4) Coverage-gap search — only when this pass sent nothing and the feature
    //    is enabled (bulletin passes handle their own silence inside the phase).
    if (args.config.gapSearchEnabled && !queue?.blocked) {
      try {
        gapSearch = await runGapSearchPhase(args.config, send.sent, true);
      } catch (error) {
        gapSearch = {
          ran: false,
          reason: "all_fetches_failed",
          queries: [],
          found: 0,
          analyzed: 0,
          sent: 0,
        };
        errors.push(`جست‌وجوی هدفمند: ${errorText(error)}`);
      }
    }
  }

  for (const failure of gapSearch?.errors ?? []) {
    errors.push(`جست‌وجوی هدفمند: ${failure}`);
  }
  if (gapSearch?.detail) errors.push(`جست‌وجوی هدفمند: ${gapSearch.detail}`);

  const finishedAt = new Date();

  return {
    ok: errors.length === 0,
    trigger: args.trigger,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    slotKey: args.slotKey ?? null,
    ingest,
    analysis,
    send,
    gapSearch,
    bulletin,
    errors: errors.slice(0, 10),
  };
}
