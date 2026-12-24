import { checkAdminAccess } from "@/lib/admin/access";
import { db } from "@/db";
import { news } from "@/db/schema";
import { getActiveAiConfig } from "@/lib/ai/config-service";
import { buildWeeklyPodcastScript, MAX_WEEKLY_PODCAST_ITEMS } from "@/lib/ai/weekly-podcast";
import { synthesizeSpeech } from "@/lib/ai/tts";
import { pickBulletinItems, resolveBulletinSettings } from "@/lib/delivery/bulletin";
import { and, desc, isNotNull, sql } from "drizzle-orm";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Manual weekly-podcast download. This route only reads analyzed articles and
 * returns an audio file; it never sends to Bale, Telegram, or any other channel.
 */
export async function POST(request: Request) {
  const access = checkAdminAccess(request);
  if (!access.authorized) {
    return Response.json({ success: false, message: access.reason }, { status: 401 });
  }

  let rows: (typeof news.$inferSelect)[];
  try {
    rows = await db
      .select()
      .from(news)
      .where(
        and(
          isNotNull(news.analyzedAt),
          sql`coalesce(${news.summary}, '') <> ''`,
          sql`${news.status} NOT IN ('DUPLICATE', 'SKIPPED_OFFTOPIC')`,
        ),
      )
      .orderBy(desc(sql`coalesce(${news.publishedAt}, ${news.createdAt})`))
      .limit(100);
  } catch {
    // Do not return database/connection details to the browser.
    return Response.json(
      { success: false, message: "خواندن مقالات از پایگاه داده ناموفق بود." },
      { status: 500 },
    );
  }

  if (rows.length === 0) {
    return Response.json(
      { success: false, message: "هنوز مقالهٔ تحلیل‌شده‌ای برای ساختن پادکست وجود ندارد." },
      { status: 404 },
    );
  }

  let maxItems = MAX_WEEKLY_PODCAST_ITEMS;
  try {
    const config = await getActiveAiConfig();
    maxItems = Math.min(
      MAX_WEEKLY_PODCAST_ITEMS,
      resolveBulletinSettings(config.decisionRules.bulletin).maxItems,
    );
  } catch {
    // The manual download still works with the safe default if configuration
    // cannot be read; article analysis and TTS remain independent.
  }

  const qualifying = rows.filter(
    (row) =>
      row.shouldSend === true ||
      ((row.importanceScore ?? 0) >= 50 && (row.relevanceScore ?? 0) >= 50),
  );
  const selected = pickBulletinItems(qualifying.length > 0 ? qualifying : rows, maxItems);
  const script = buildWeeklyPodcastScript(
    selected.map((item) => ({
      title: item.title,
      translatedTitle: item.translatedTitle,
      summary: item.summary,
      whyItMatters: item.whyItMatters,
      publisher: item.source,
    })),
    { maxItems: selected.length },
  );

  if (!script.trim()) {
    return Response.json(
      { success: false, message: "متن پادکست خالی است؛ ابتدا چند مقاله را تحلیل کنید." },
      { status: 400 },
    );
  }

  try {
    // The script builder stays below this cap. Raising it here also makes the
    // manual weekly download independent of a small sample-only TTS default.
    const result = await synthesizeSpeech(script, {
      env: { ...process.env, AI_TTS_MAX_CHARS: "4000" },
    });
    if (!result.ok) {
      return Response.json(
        {
          success: false,
          message: result.message,
          code: result.code ?? null,
          detail: result.detail ?? null,
        },
        { status: 502 },
      );
    }

    const contentType = result.format === "wav" ? "audio/wav" : "audio/mpeg";
    return new Response(result.bytes as unknown as BodyInit, {
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="ecoai-weekly-podcast.${result.format}"`,
        "Cache-Control": "no-store",
        "X-Podcast-Item-Count": String(selected.length),
        "X-Podcast-Format": result.format,
      },
    });
  } catch {
    // Unexpected provider errors are kept out of the response as well; the
    // structured TTS failures above are already secret-redacted.
    return Response.json(
      { success: false, message: "ساخت فایل صوتی پادکست ناموفق بود." },
      { status: 502 },
    );
  }
}
