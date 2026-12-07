import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflows = [
  ["scheduled-agent.yml", "scheduled auto-publish"],
  ["scheduled-ingest.yml", "scheduled ingest"],
];

function extractRunScript(source) {
  const lines = source.split(/\r?\n/);
  const runIndex = lines.findIndex((line) => line.startsWith("        run: |"));
  assert.notEqual(runIndex, -1, "workflow must contain a shell run step");
  const script = [];
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() === "") {
      script.push("");
      continue;
    }
    if (!line.startsWith("          ")) break;
    script.push(line.slice(10));
  }
  return script.join("\n");
}

test("scheduled workflows fail visibly when APP_URL is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scheduled-workflow-test-"));
  try {
    for (const [file, label] of workflows) {
      const source = await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
      const script = extractRunScript(source);
      const summaryPath = join(dir, `${file}.summary`);
      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
        encoding: "utf8",
        env: { ...process.env, APP_URL: "", ADMIN_ACCESS_KEY: "", GITHUB_STEP_SUMMARY: summaryPath },
      });

      assert.equal(result.status, 1, `${label} should fail, not silently skip; stderr=${result.stderr}`);
      assert.match(result.stdout, /APP_URL secret is not set/);
      assert.match(await readFile(summaryPath, "utf8"), /Set APP_URL and ADMIN_ACCESS_KEY/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
