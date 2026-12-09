/**
 * Scheduled automatic publishing — pure logic (no DB, no network).
 *
 * The assistant can run a full "fetch → analyze → send" pass at fixed local
 * times (e.g. 08:00 and 20:00 in Asia/Tehran). This module owns everything that
 * can be unit-tested without a database:
 *
 *   - the schedule configuration shape + defaults + validation,
 *   - timezone-aware "is a slot due right now?" calculation,
 *   - the next scheduled run,
 *   - Persian descriptions for the dashboard.
 *
 * Times are stored as "HH:MM" wall-clock strings interpreted in `timezone`.
 * A slot stays runnable for `SCHEDULE_GRACE_MINUTES` after its nominal time so
 * a delayed cron / sleeping free-tier host still catches up exactly once
 * (`lastRunSlot` in the DB prevents double runs).
 */

import type { DeliveryTarget } from "@/lib/delivery/types";

export const SCHEDULE_TIMEZONES = [
  "Asia/Tehran",
  "UTC",
  "Europe/Berlin",
  "Europe/London",
  "Asia/Dubai",
  "Asia/Istanbul",
  "America/New_York",
] as const;

/**
 * How long after a slot's nominal time the scheduler may still start it.
 * Sized for free-tier hosts (cold start) and GitHub Actions cron delays.
 */
export const SCHEDULE_GRACE_MINUTES = 60;

/** GitHub Actions cron can lag for hours under load; do not flag healthy delayed ticks as dead. */
export const EXTERNAL_CRON_STALE_AFTER_MS = 8 * 60 * 60 * 1000;

export function isExternalCronStale(lastTickAt: Date | null | undefined, now = Date.now()): boolean {
  return !lastTickAt || now - lastTickAt.getTime() > EXTERNAL_CRON_STALE_AFTER_MS;
}

/** How the channel receives news: per-item messages, a digest, or both. */
export type PublishMode = "single" | "bulletin" | "both";

export const PUBLISH_MODES: PublishMode[] = ["single", "bulletin", "both"];

export type AgentScheduleConfig = {
  enabled: boolean;
  /** IANA timezone the `times` are interpreted in. */
  timezone: string;
  /** Local wall-clock times, "HH:MM", sorted and unique. */
  times: string[];
  destination: DeliveryTarget;
  minImportance: number;
  minRelevance: number;
  minNovelty: number;
  requireAiRecommendation: boolean;
  /** How many pending articles one scheduled run may analyze. */
  maxAnalyze: number;
  /** Upper bound of articles sent in one scheduled run. */
  maxSend: number;
  /**
   * Coverage-gap search: when a pass has nothing to send, search news feeds for
   * the coverage topics and push the results through the normal pipeline.
   */
  gapSearchEnabled: boolean;
  /** Manual search queries (newline-separated in the UI). null => derive from topics. */
  gapSearchQueries: string[] | null;
  /** Publishing format: per-item messages, bulletin digest at fixed hours, or both. */
  publishMode: PublishMode;
  /** Bulletin local times "HH:MM" (used when publishMode includes bulletin). */
  bulletinTimes: string[];
  /**
   * Weekdays the bulletin may publish on, JavaScript convention
   * (0 = Sunday … 6 = Saturday). `null` => every day, which is the historical
   * behaviour. Setting e.g. `[5]` makes the digest a weekly bulletin on Fridays.
   * The per-item ("single") sending is never limited by this — only the digest.
   */
  bulletinDays: number[] | null;
};

export type ScheduleIngestSummary = {
  attempted: boolean;
  sources: number;
  created: number;
  duplicates: number;
  failed: number;
  detail?: string;
};

export type ScheduleAnalysisSummary = {
  selected: number;
  analyzed: number;
  failed: number;
  skippedOfftopic: number;
};

/** One candidate that was analyzed but rejected by the send rule (why it was not sent). */
export type ScheduleSendRejection = {
  title: string;
  /** Machine-readable codes, e.g. "relevance_below_threshold". */
  reasons: string[];
};

export type ScheduleSendSummary = {
  enabled: boolean;
  destination: string;
  considered: number;
  matched: number;
  sent: number;
  skippedDuplicates: number;
  skippedReview: number;
  failed: number;
  /** Up to a handful of rejected candidates, so thresholds can be tuned from real data. */
  rejected?: ScheduleSendRejection[];
  /** true in bulletin mode: items were held for the digest, not dropped. */
  heldForBulletin?: boolean;
};

/** Result of the bulletin phase (digest build + send). */
export type ScheduleBulletinSummary = {
  attempted: boolean;
  sent: boolean;
  /** How many news items were packed into the digest. */
  itemCount: number;
  /** Why it was skipped ("no_qualifying_items" | "nothing_new" | "delivery_failed"), null on success. */
  reason: string | null;
  /** Each destination is reported separately; local is not a Bale delivery. */
  destinations?: Array<{ destination: "local" | "bale"; sent: boolean; reason: string | null; detail?: string }>;
};

/** Result of the optional coverage-gap search phase of one pass. */
export type ScheduleGapSummary = {
  ran: boolean;
  /** Why it did not run ("already_sent" | "cooldown" | "no_queries" | "all_fetches_failed"), null on success. */
  reason: string | null;
  /** Root-cause detail when the phase failed. */
  detail?: string;
  /** Per-article analysis failures are retryable and do not stop this phase. */
  analysisFailed?: number;
  errors?: string[];
  queries: string[];
  found: number;
  analyzed: number;
  sent: number;
};

/** Result of one scheduled (or manually forced) full pass, stored on the row. */
export type AgentRunSummary = {
  ok: boolean;
  trigger: "schedule" | "manual";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  slotKey: string | null;
  ingest: ScheduleIngestSummary | null;
  analysis: ScheduleAnalysisSummary | null;
  send: ScheduleSendSummary | null;
  /** Present when the coverage-gap search feature is enabled. */
  gapSearch?: ScheduleGapSummary | null;
  /** Present on bulletin passes (or any pass where the digest was built). */
  bulletin?: ScheduleBulletinSummary | null;
  errors: string[];
};

export const DEFAULT_AGENT_SCHEDULE: AgentScheduleConfig = {
  enabled: false,
  timezone: "Asia/Tehran",
  times: ["08:00"],
  destination: "bale",
  minImportance: 50,
  minRelevance: 50,
  minNovelty: 0,
  requireAiRecommendation: false,
  maxAnalyze: 20,
  maxSend: 10,
  gapSearchEnabled: false,
  gapSearchQueries: null,
  publishMode: "single",
  bulletinTimes: ["08:00", "14:00"],
  bulletinDays: null,
};

/**
 * Persian weekday labels, keyed by the JavaScript weekday number. The digest
 * operator reads these in the picker, so a hand-written `[5]` in JSON can be
 * checked against «جمعه» without a calendar.
 */
export const WEEKDAY_LABELS_FA: Record<number, string> = {
  6: "شنبه",
  0: "یکشنبه",
  1: "دوشنبه",
  2: "سه‌شنبه",
  3: "چهارشنبه",
  4: "پنجشنبه",
  5: "جمعه",
};

/** Picker/render order: the Iranian week starts on Saturday. */
export const BULLETIN_WEEKDAY_ORDER: number[] = [6, 0, 1, 2, 3, 4, 5];

/**
 * Accepted weekday spellings. Names (not bare numbers) are the recommended way
 * to write the config, because `0` meaning "Sunday" is a JavaScript quirk that
 * is easy to get wrong by hand.
 */
const WEEKDAY_TOKENS: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
  "شنبه": 6, "یکشنبه": 0, "دوشنبه": 1, "سهشنبه": 2, "چهارشنبه": 3, "پنجشنبه": 4, "جمعه": 5,
  // Arabic spellings (with and without the article), so a pasted name works.
  "السبت": 6, " السبت": 6, "احد": 0, "أحد": 0, "الاثنين": 1, "الأثنين": 1, "أثنين": 1,
  "الثلاثاء": 2, "ثلاثاء": 2, "الاربعاء": 3, "الأربعاء": 3, "أربعاء": 3, "الخميس": 4, "خميس": 4,
  "الجمعة": 5, "جمعة": 5,
};

/** Folds a user-typed weekday to a comparable key (digits, ZWNJ, ي/ك variants). */
function normalizeWeekdayToken(value: string): string {
  return value
    .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .trim()
    .toLowerCase()
    .replace(/[\u200c\u200d]/g, "") // ZWNJ/ZWJ: «سه‌شنبه» === «سهشنبه»
    .replace(/\u064a/g, "\u06cc") // Arabic ي -> Persian ی
    .replace(/\u0643/g, "\u06a9") // Arabic ك -> Persian ک
    .replace(/\u0640/g, ""); // tatweel
}

function weekdayValueOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6) return value;
  if (typeof value !== "string") return null;
  const token = normalizeWeekdayToken(value);
  if (/^\d$/.test(token)) {
    const numeric = Number.parseInt(token, 10);
    return numeric >= 0 && numeric <= 6 ? numeric : null;
  }
  const mapped = WEEKDAY_TOKENS[token];
  return typeof mapped === "number" ? mapped : null;
}

/**
 * Turns any shape of day input (array, comma string, Persian names, numbers)
 * into a sorted unique list. Empty/invalid input means "every day" (`null`),
 * never "never" — a typo must not silently mute the digest for the week.
 */
export function normalizeBulletinDays(input: unknown): number[] | null {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input === "string" && ["all", "everyday", "هرروز", "هر روز", "daily"].includes(input.trim().toLowerCase())) {
    return null;
  }
  const raw: unknown[] = Array.isArray(input) ? input : String(input).split(/[,،\s/|]+/);
  const days = new Set<number>();
  for (const entry of raw) {
    const day = weekdayValueOf(entry);
    if (day !== null) days.add(day);
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : null;
}

/** Weekday (0=Sun…6=Sat) of a `YYYY-MM-DD` calendar date, timezone-independent. */
export function weekdayOfDateKey(dateKey: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return null;
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(day.getTime()) ? null : day.getUTCDay();
}

/** true when `days` is an explicit allow-list (weekly/selected-days cadence). */
export function isBulletinWeeklyCadence(days: number[] | null | undefined): boolean {
  const normalized = normalizeBulletinDays(days);
  return normalized !== null && normalized.length < 7;
}

/** Persian cadence for dashboards: «هر روز» / «فقط جمعه» / «سه‌شنبه و جمعه». */
export function bulletinCadenceLabel(days: number[] | null | undefined): string {
  const normalized = normalizeBulletinDays(days);
  if (!normalized || normalized.length === 0) return "هر روز";
  if (normalized.length === 7) return "هر روز";
  const names = normalized.map((day) => WEEKDAY_LABELS_FA[day] ?? String(day));
  return `فقط ${names.join(" و ")}`;
}

/**
 * How many days of news a digest run should cover.
 *
 * 0 = no window at all, which is what a daily bulletin has always done (it takes
 * whatever is still undelivered, so a missed run self-heals the next morning).
 *
 * Once bulletin *days* are configured the digest becomes a periodical, and an
 * unbounded window would mix last month's unread backlog into "this week". The
 * window is then the largest gap between two consecutive bulletin days — one
 * Friday a week means 7 days, Tuesday+Friday means 4 — so every issue covers
 * exactly the news that arrived since the previous issue could have run.
 */
export function bulletinLookbackDays(days: number[] | null | undefined): number {
  const normalized = normalizeBulletinDays(days);
  if (!normalized || normalized.length === 0 || normalized.length >= 7) return 0;
  if (normalized.length === 1) return 7;

  let maxGap = 1;
  for (let index = 0; index < normalized.length; index += 1) {
    const current = normalized[index];
    const next =
      index + 1 < normalized.length ? normalized[index + 1] : normalized[0] + 7;
    maxGap = Math.max(maxGap, next - current);
  }
  return Math.min(7, maxGap);
}

export type TimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidTime(value: unknown): value is string {
  return typeof value === "string" && HHMM_PATTERN.test(value);
}

/** "8:5" → "08:05"; invalid values are dropped. */
export function normalizeTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Users type «۱۴:۳۰» / «١٤:٣٠» — map Persian and Arabic-Indic digits to ASCII
  // first so valid times are never dropped silently.
  const asciiDigits = value
    .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660));
  const trimmed = asciiDigits.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Normalizes, dedupes and sorts a list of times. Invalid entries are dropped. */
export function normalizeTimes(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const times = input
    .map((value) => normalizeTime(value))
    .filter((value): value is string => Boolean(value));
  return [...new Set(times)].sort();
}

export function timeToMinutes(time: string): number {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of `date` in `timeZone`. */
export function getZonedParts(date: Date, timeZone: string): TimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    // Some engines still emit "24" for midnight even with h23.
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function dateKeyOf(parts: Pick<TimeParts, "year" | "month" | "day">): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/** Milliseconds that `timeZone` is ahead of UTC at the given instant. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = getZonedParts(date, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const truncated = Math.floor(date.getTime() / 60_000) * 60_000;
  return asUtc - truncated;
}

/** Converts a wall-clock time in `timeZone` to the matching UTC instant. */
export function zonedTimeToUtc(dateKey: string, time: string, timeZone: string): Date {
  const [year, month, day] = dateKey.split("-").map(Number);
  const minutes = timeToMinutes(time);
  const wall = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);

  let guess = wall;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const offset = zoneOffsetMs(new Date(guess), timeZone);
    const next = wall - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function addDaysToKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/**
 * Grace window that fits the configured cadence.
 *
 * A dense schedule (e.g. every 30 minutes) must not keep a missed older slot
 * runnable for a full hour: at 09:05 both 08:30 (unrun) and 09:00 would match,
 * and a tick where 09:00 already ran could still trigger a late 08:30 pass.
 * Capping the window at the smallest gap between slots guarantees at most one
 * runnable slot per cadence while keeping the generous 60-minute default for
 * sparse schedules (one or two times a day).
 */
export function effectiveGraceMinutes(times: string[], fallback = SCHEDULE_GRACE_MINUTES): number {
  const normalized = normalizeTimes(times);
  if (normalized.length < 2) return fallback;

  let minGap = 24 * 60;
  for (let index = 0; index < normalized.length; index += 1) {
    const current = timeToMinutes(normalized[index]);
    const next =
      index + 1 < normalized.length ? timeToMinutes(normalized[index + 1]) : timeToMinutes(normalized[0]) + 24 * 60;
    minGap = Math.min(minGap, next - current);
  }

  return Math.max(1, Math.min(fallback, minGap));
}

export type DueSlot =
  | { due: true; slotKey: string; slotAt: Date; slotTime: string }
  | {
      due: false;
      /** `not_scheduled_day` = today is not one of the configured bulletin days. */
      reason: "disabled" | "no_times" | "not_due" | "already_ran" | "not_scheduled_day";
      nextRunAt: Date | null;
    };

/**
 * Decides whether any configured slot is currently runnable.
 *
 * A slot is runnable when the local time is within [`time`, `time + grace`) and
 * the exact slot (`YYYY-MM-DDTHH:MM` local) has not run yet (`lastRunSlot`).
 */
export function computeDueSlot(args: {
  now: Date;
  config: Pick<AgentScheduleConfig, "enabled" | "timezone" | "times">;
  lastRunSlot?: string | null;
  graceMinutes?: number;
}): DueSlot {
  const { now, config, lastRunSlot } = args;
  const times = normalizeTimes(config.times);

  if (!config.enabled) return { due: false, reason: "disabled", nextRunAt: null };
  if (times.length === 0) return { due: false, reason: "no_times", nextRunAt: null };

  const grace = args.graceMinutes ?? effectiveGraceMinutes(times);

  const parts = getZonedParts(now, config.timezone);
  const dateKey = dateKeyOf(parts);
  const nowMinutes = parts.hour * 60 + parts.minute;

  let match: { slotKey: string; slotTime: string; minutes: number } | null = null;
  let alreadyRan = false;

  for (const time of times) {
    const minutes = timeToMinutes(time);
    if (nowMinutes < minutes || nowMinutes >= minutes + grace) continue;

    const slotKey = `${dateKey}T${time}`;
    if (lastRunSlot && lastRunSlot >= slotKey) {
      alreadyRan = true;
      continue;
    }
    if (!match || minutes > match.minutes) match = { slotKey, slotTime: time, minutes };
  }

  const next = computeNextRun({ now, config });

  if (match) {
    return {
      due: true,
      slotKey: match.slotKey,
      slotTime: match.slotTime,
      slotAt: zonedTimeToUtc(dateKey, match.slotTime, config.timezone),
    };
  }

  return {
    due: false,
    reason: alreadyRan ? "already_ran" : "not_due",
    nextRunAt: next?.at ?? null,
  };
}

/**
 * Bulletin twin of `computeDueSlot`: a bulletin slot (`YYYY-MM-DDTHH:MM` of a
 * `bulletinTimes` entry) is runnable within its grace window and not yet
 * claimed in `lastBulletinSlot`. Only active when the publish mode includes
 * bulletins ("bulletin" or "both").
 */
export function computeDueBulletinSlot(args: {
  now: Date;
  config: Pick<AgentScheduleConfig, "enabled" | "timezone" | "bulletinTimes" | "bulletinDays" | "publishMode">;
  lastBulletinSlot?: string | null;
  graceMinutes?: number;
}): DueSlot {
  const { now, config, lastBulletinSlot } = args;
  const times = normalizeTimes(config.bulletinTimes);
  const modeWantsBulletin = config.publishMode === "bulletin" || config.publishMode === "both";

  if (!config.enabled || !modeWantsBulletin) return { due: false, reason: "disabled", nextRunAt: null };
  if (times.length === 0) return { due: false, reason: "no_times", nextRunAt: null };

  const parts = getZonedParts(now, config.timezone);
  const dateKey = dateKeyOf(parts);

  // Weekly (or selected-days) digest: today must be one of the bulletin days.
  // Deliberately checked on the *zoned calendar date*, never on `now.getUTCDay()`
  // — a Tehran 00:30 Friday is Friday even though UTC still says Thursday.
  const days = normalizeBulletinDays(config.bulletinDays);
  if (days && !days.includes(weekdayOfDateKey(dateKey) ?? -1)) {
    return { due: false, reason: "not_scheduled_day", nextRunAt: computeNextBulletinRun({ now, config })?.at ?? null };
  }
  const nowMinutes = parts.hour * 60 + parts.minute;

  let match: { slotKey: string; slotTime: string; minutes: number } | null = null;
  let alreadyRan = false;

  for (const time of times) {
    const minutes = timeToMinutes(time);
    if (nowMinutes < minutes || (args.graceMinutes !== undefined && nowMinutes >= minutes + args.graceMinutes)) continue;

    const slotKey = `B${dateKey}T${time}`;
    if (lastBulletinSlot && lastBulletinSlot >= slotKey) {
      alreadyRan = true;
      continue;
    }
    if (!match || minutes > match.minutes) match = { slotKey, slotTime: time, minutes };
  }

  const next = computeNextBulletinRun({ now, config });

  if (match) {
    return {
      due: true,
      slotKey: match.slotKey,
      slotTime: match.slotTime,
      slotAt: zonedTimeToUtc(dateKey, match.slotTime, config.timezone),
    };
  }

  return {
    due: false,
    reason: alreadyRan ? "already_ran" : "not_due",
    nextRunAt: next?.at ?? null,
  };
}

/** First bulletin slot strictly after `now` (14-day lookahead). */
export function computeNextBulletinRun(args: {
  now: Date;
  config: Pick<AgentScheduleConfig, "timezone" | "bulletinTimes" | "bulletinDays">;
}): { at: Date; slotKey: string; time: string } | null {
  const times = normalizeTimes(args.config.bulletinTimes);
  if (times.length === 0) return null;
  const days = normalizeBulletinDays(args.config.bulletinDays);

  const todayKey = dateKeyOf(getZonedParts(args.now, args.config.timezone));

  for (let dayOffset = 0; dayOffset < 14; dayOffset += 1) {
    const dateKey = addDaysToKey(todayKey, dayOffset);
    if (days && !days.includes(weekdayOfDateKey(dateKey) ?? -1)) continue;
    for (const time of times) {
      const at = zonedTimeToUtc(dateKey, time, args.config.timezone);
      if (at.getTime() > args.now.getTime()) {
        return { at, slotKey: `B${dateKey}T${time}`, time };
      }
    }
  }

  return null;
}

/**
 * First configured slot strictly after `now` (looks up to 14 days ahead).
 */
export function computeNextRun(args: {
  now: Date;
  config: Pick<AgentScheduleConfig, "timezone" | "times">;
}): { at: Date; slotKey: string; time: string } | null {
  const times = normalizeTimes(args.config.times);
  if (times.length === 0) return null;

  const todayKey = dateKeyOf(getZonedParts(args.now, args.config.timezone));

  for (let dayOffset = 0; dayOffset < 14; dayOffset += 1) {
    const dateKey = addDaysToKey(todayKey, dayOffset);
    for (const time of times) {
      const at = zonedTimeToUtc(dateKey, time, args.config.timezone);
      if (at.getTime() > args.now.getTime()) {
        return { at, slotKey: `${dateKey}T${time}`, time };
      }
    }
  }

  return null;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function readBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(lowered)) return true;
    if (["0", "false", "no", "off"].includes(lowered)) return false;
  }
  return fallback;
}

const DESTINATIONS: DeliveryTarget[] = ["local", "bale", "both"];

/**
 * Lenient read used for DB rows / API bodies: unknown/invalid fields fall back
 * to defaults instead of failing the whole request.
 */
export function coerceScheduleConfig(raw: Record<string, unknown> | null | undefined): AgentScheduleConfig {
  const source = raw ?? {};
  const times = normalizeTimes(source.times);
  const timezone =
    typeof source.timezone === "string" && isValidTimeZone(source.timezone.trim())
      ? source.timezone.trim()
      : DEFAULT_AGENT_SCHEDULE.timezone;
  const destination = DESTINATIONS.includes(source.destination as DeliveryTarget)
    ? (source.destination as DeliveryTarget)
    : DEFAULT_AGENT_SCHEDULE.destination;

  return {
    enabled: readBool(source.enabled, DEFAULT_AGENT_SCHEDULE.enabled),
    timezone,
    // An empty list is allowed while saving (the API validates it), but it can
    // never produce a runnable schedule.
    times: times.length > 0 ? times : [],
    destination,
    minImportance: clampInt(source.minImportance, DEFAULT_AGENT_SCHEDULE.minImportance, 0, 100),
    minRelevance: clampInt(source.minRelevance, DEFAULT_AGENT_SCHEDULE.minRelevance, 0, 100),
    minNovelty: clampInt(source.minNovelty, DEFAULT_AGENT_SCHEDULE.minNovelty, 0, 100),
    requireAiRecommendation: readBool(
      source.requireAiRecommendation,
      DEFAULT_AGENT_SCHEDULE.requireAiRecommendation,
    ),
    maxAnalyze: clampInt(source.maxAnalyze, DEFAULT_AGENT_SCHEDULE.maxAnalyze, 1, 30),
    maxSend: clampInt(source.maxSend, DEFAULT_AGENT_SCHEDULE.maxSend, 1, 50),
    gapSearchEnabled: readBool(source.gapSearchEnabled, DEFAULT_AGENT_SCHEDULE.gapSearchEnabled),
    gapSearchQueries: coerceGapQueries(source.gapSearchQueries),
    publishMode: PUBLISH_MODES.includes(source.publishMode as PublishMode)
      ? (source.publishMode as PublishMode)
      : DEFAULT_AGENT_SCHEDULE.publishMode,
    bulletinTimes: normalizeTimes(source.bulletinTimes ?? DEFAULT_AGENT_SCHEDULE.bulletinTimes),
    bulletinDays: normalizeBulletinDays(source.bulletinDays ?? DEFAULT_AGENT_SCHEDULE.bulletinDays),
  };
}

/** Accepts a JSON array or a newline-separated string of manual search queries. */
function coerceGapQueries(value: unknown): string[] | null {
  const raw: string[] = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : typeof value === "string"
      ? value.split(/\r?\n/)
      : [];
  const cleaned = raw
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.length <= 200)
    .slice(0, 5);
  return cleaned.length > 0 ? cleaned : null;
}

export type ScheduleValidation =
  | { ok: true; config: AgentScheduleConfig }
  | { ok: false; errors: string[] };

/** Strict validation for save requests (returns Persian, actionable errors). */
export function validateScheduleInput(raw: unknown): ScheduleValidation {
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["بدنه درخواست باید یک شیء JSON باشد."] };
  }

  const source = raw as Record<string, unknown>;
  const errors: string[] = [];

  const config = coerceScheduleConfig(source);

  if (!Array.isArray(source.times)) {
    errors.push("فهرست زمان‌ها (times) باید آرایه‌ای از رشته‌های HH:MM باشد.");
  } else {
    const invalid = source.times.filter((value) => normalizeTime(value) === null).length;
    const normalized = normalizeTimes(source.times);

    if (invalid > 0) {
      errors.push("برخی زمان‌ها نامعتبر بودند؛ قالب درست HH:MM است (مثلاً 08:30).");
    }
    if (config.enabled && normalized.length === 0) {
      errors.push("برای فعال‌سازی زمان‌بندی، حداقل یک زمان ارسال لازم است.");
    }
    if (
      (config.publishMode === "bulletin" || config.publishMode === "both") &&
      config.bulletinTimes.length === 0
    ) {
      errors.push("برای حالت بولتن، حداقل یک ساعت انتشار بولتن لازم است.");
    }
    // Day names/numbers are optional, but a *provided* list that normalizes to
    // nothing means every entry was garbage — say so instead of quietly
    // falling back to "every day" and surprising the operator on Friday.
    if (source.bulletinDays !== undefined && source.bulletinDays !== null && source.bulletinDays !== "") {
      if (config.bulletinDays === null) {
        errors.push(
          "روزهای بولتن نامعتبر بود؛ نام روز (مثلاً «جمعه» یا friday) یا عدد ۰ تا ۶ بفرستید. برای «هر روز» این فیلد را خالی بگذارید.",
        );
      } else if (config.publishMode === "bulletin" && config.bulletinDays.length > 0 && config.bulletinTimes.length === 0) {
        errors.push("وقتی بولتن فقط در روزهای مشخصی منتشر می‌شود، حداقل یک ساعت بولتن لازم است.");
      }
    }
    // Duplicates are harmless and silently removed by normalizeTimes().
    config.times = normalized;
  }

  if (typeof source.timezone === "string" && !isValidTimeZone(source.timezone.trim())) {
    errors.push("منطقه زمانی نامعتبر است.");
  } else if (typeof source.timezone !== "string") {
    errors.push("منطقه زمانی (timezone) الزامی است.");
  }

  if (source.destination !== undefined && !DESTINATIONS.includes(source.destination as DeliveryTarget)) {
    errors.push("مقصد باید یکی از local، bale یا both باشد.");
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, config };
}

const DESTINATION_LABELS: Record<DeliveryTarget, string> = {
  local: "صندوق محلی (Local)",
  bale: "بله",
  both: "بله و صندوق محلی",
};

export function destinationLabel(destination: DeliveryTarget): string {
  return DESTINATION_LABELS[destination] ?? destination;
}

/** Persian, human-readable summary for the dashboard card. */
export function describeSchedule(config: AgentScheduleConfig): string[] {
  if (!config.enabled) return ["زمان‌بندی خودکار: خاموش"];
  return [
    `ارسال خودکار: ${config.times.join(" و ")} (${config.timezone})`,
    `مقصد: ${destinationLabel(config.destination)}`,
    `در هر اجرا: حداکثر ${config.maxAnalyze} تحلیل و ${config.maxSend} ارسال`,
    `حداقل اهمیت ${config.minImportance}٪ · مرتبط بودن ${config.minRelevance}٪`,
    ...(config.publishMode === "single" || config.bulletinTimes.length === 0
      ? []
      : [
          `بولتن: ${config.bulletinTimes.join(" و ")} — ${bulletinCadenceLabel(config.bulletinDays)}` +
            (bulletinLookbackDays(config.bulletinDays) > 0
              ? ` (پوشش ${bulletinLookbackDays(config.bulletinDays)} روز اخیر)`
              : ""),
        ]),
  ];
}
