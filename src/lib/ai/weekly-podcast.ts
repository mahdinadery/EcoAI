/**
 * Pure speech-script builder for the manual weekly podcast download.
 *
 * This module deliberately has no database, network, or provider imports so the
 * script can be tested without credentials. Automatic Bale/Telegram delivery is
 * intentionally not part of this module.
 */

export type WeeklyPodcastItem = {
  title: string;
  translatedTitle?: string | null;
  summary?: string | null;
  whyItMatters?: string | null;
  publisher?: string | null;
};

/** Leave headroom below the provider's 4,000-character request limit. */
export const WEEKLY_PODCAST_MAX_CHARS = 3500;
export const MAX_WEEKLY_PODCAST_ITEMS = 5;

const INTRO =
  "سلام. این پادکست هفتگی EcoAI است. در این قسمت، خلاصهٔ مهم‌ترین مقالات هفته را می‌شنوید.";
const OUTRO = "امیدوارم این خلاصه برای شما مفید بوده باشد. تا قسمت بعدی.";

/** Remove markup and URLs that should not be read aloud by a speech model. */
export function cleanPodcastSpeech(text: string | null | undefined): string {
  return (text ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[#*_`~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const window = text.slice(0, Math.max(1, maxChars));
  const boundary = Math.max(
    window.lastIndexOf("۔"),
    window.lastIndexOf("."),
    window.lastIndexOf("!"),
    window.lastIndexOf("؟"),
    window.lastIndexOf("?"),
  );
  const space = window.lastIndexOf(" ");
  const cut = boundary > 0 ? boundary + 1 : space > 0 ? space : maxChars;
  return window.slice(0, cut).trim();
}

function itemScript(item: WeeklyPodcastItem, index: number): string {
  const title = cleanPodcastSpeech(item.translatedTitle) || cleanPodcastSpeech(item.title);
  const body = cleanPodcastSpeech(item.summary) || cleanPodcastSpeech(item.whyItMatters);
  const publisher = cleanPodcastSpeech(item.publisher);
  if (!title) return "";
  const parts = [`مقالهٔ ${index + 1}: ${title}`];
  if (publisher) parts.push(`منبع: ${publisher}.`);
  if (body) parts.push(body);
  return parts.join(" ").trim();
}

/**
 * Build a compact, read-aloud script and keep it below the TTS request cap.
 * Items are added until the budget is full; the closing sentence is preserved.
 */
export function buildWeeklyPodcastScript(
  items: WeeklyPodcastItem[],
  options: { maxItems?: number } = {},
): string {
  const maxItems = Math.max(
    0,
    Math.min(
      MAX_WEEKLY_PODCAST_ITEMS,
      Number.isFinite(options.maxItems) ? Math.trunc(options.maxItems!) : MAX_WEEKLY_PODCAST_ITEMS,
    ),
  );
  const chunks = [INTRO];
  let used = INTRO.length + OUTRO.length + (items.length > 0 ? 4 : 2);

  for (const [index, item] of items.slice(0, maxItems).entries()) {
    const candidate = itemScript(item, index);
    if (!candidate) continue;
    const available = WEEKLY_PODCAST_MAX_CHARS - used - 2;
    if (available < 80) break;
    const fitted = candidate.length <= available ? candidate : truncateAtWord(candidate, available);
    if (!fitted) break;
    chunks.push(fitted);
    used += fitted.length + 2;
    if (fitted.length < candidate.length) break;
  }

  chunks.push(OUTRO);
  return chunks.join("\n\n").trim();
}
