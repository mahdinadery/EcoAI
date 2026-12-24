import assert from "node:assert/strict";
import test from "node:test";

import {
  buildWeeklyPodcastScript,
  cleanPodcastSpeech,
  MAX_WEEKLY_PODCAST_ITEMS,
  WEEKLY_PODCAST_MAX_CHARS,
} from "../src/lib/ai/weekly-podcast.ts";

test("weekly podcast script reads article titles and summaries without URLs or markup", () => {
  const script = buildWeeklyPodcastScript([
    {
      title: "Original title",
      translatedTitle: "عنوان فارسی مقاله",
      summary: "این یک خلاصهٔ فارسی است. [لینک](https://example.com/article)",
      publisher: "arXiv",
    },
  ]);

  assert.match(script, /پادکست هفتگی EcoAI/);
  assert.match(script, /مقالهٔ 1: عنوان فارسی مقاله/);
  assert.match(script, /این یک خلاصهٔ فارسی است/);
  assert.doesNotMatch(script, /https?:\/\//);
  assert.doesNotMatch(script, /\[لینک\]/);
  assert.match(script, /تا قسمت بعدی/);
});

test("weekly podcast script respects item and character limits", () => {
  const items = Array.from({ length: 12 }, (_, index) => ({
    title: `عنوان مقالهٔ ${index + 1}`,
    summary: "این متن برای آزمایش سقف طول پادکست است. ".repeat(30),
  }));
  const script = buildWeeklyPodcastScript(items);

  assert.ok(script.length <= WEEKLY_PODCAST_MAX_CHARS, `script length was ${script.length}`);
  assert.ok((script.match(/مقالهٔ \d+:/g) ?? []).length <= MAX_WEEKLY_PODCAST_ITEMS);
  assert.match(script, /تا قسمت بعدی/);
});

test("cleanPodcastSpeech handles empty and markup-heavy input", () => {
  assert.equal(cleanPodcastSpeech(null), "");
  assert.equal(cleanPodcastSpeech("  [عنوان](https://example.com)   **متن**  "), "عنوان متن");
});
