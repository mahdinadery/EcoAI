import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function installCurlMock(dir) {
  const path = join(dir, "curl");
  await writeFile(
    path,
    `#!/usr/bin/env bash
set -euo pipefail
output=""
while (($#)); do
  if [[ "$1" == "-o" ]]; then
    output="$2"
    shift 2
  else
    shift
  fi
done
printf '%s' "$MOCK_BODY" > "$output"
printf '\\nHTTP status: %s\\n' "$MOCK_HTTP_STATUS"
exit "$MOCK_CURL_EXIT"
`,
  );
  await chmod(path, 0o755);
}

function runWorkflowScript(script, { env = {}, cwd } = {}) {
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("auto-publish also ticks after successful ingestion on main", async () => {
  const source = await readFile(new URL("../.github/workflows/scheduled-agent.yml", import.meta.url), "utf8");
  assert.match(source, /workflow_run:\s*\n\s*workflows: \["Scheduled news ingest"\]\s*\n\s*types: \[completed\]/);
  assert.match(source, /github\.event\.workflow_run\.head_branch == 'main'/);
  assert.match(source, /github\.event\.workflow_run\.event == 'schedule'/);
  assert.match(source, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(source, /cron: "\*\/5 \* \* \* \*"/);
});

test("scheduled workflows fail visibly when APP_URL is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scheduled-workflow-test-"));
  try {
    for (const [file, label] of workflows) {
      const source = await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
      const script = extractRunScript(source);
      const summaryPath = join(dir, `${file}.summary`);
      const result = runWorkflowScript(script, {
        env: { APP_URL: "", ADMIN_ACCESS_KEY: "", GITHUB_STEP_SUMMARY: summaryPath },
      });

      assert.equal(result.status, 1, `${label} should fail, not silently skip; stderr=${result.stderr}`);
      assert.match(result.stdout, /APP_URL secret is not set/);
      assert.match(await readFile(summaryPath, "utf8"), /Set APP_URL and ADMIN_ACCESS_KEY/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scheduled workflows fail visibly when ADMIN_ACCESS_KEY is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scheduled-workflow-auth-test-"));
  try {
    for (const [file, label] of workflows) {
      const source = await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
      const script = extractRunScript(source);
      const summaryPath = join(dir, `${file}.summary`);
      const result = runWorkflowScript(script, {
        env: {
          APP_URL: "https://ecoai.example.test",
          ADMIN_ACCESS_KEY: "",
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      });

      assert.equal(result.status, 1, `${label} should fail before sending an unauthenticated request`);
      assert.match(result.stdout, /ADMIN_ACCESS_KEY secret is not set/);
      assert.match(await readFile(summaryPath, "utf8"), /Set APP_URL and ADMIN_ACCESS_KEY/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scheduled workflows configure transient retries and expose permanent error responses", async () => {
  for (const [file, label] of workflows) {
    const dir = await mkdtemp(join(tmpdir(), "scheduled-workflow-http-test-"));
    try {
      await installCurlMock(dir);
      const source = await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
      const script = extractRunScript(source);
      assert.match(script, /--retry 5/, `${label} should have enough transient retries`);
      assert.match(script, /--retry-max-time/, `${label} should bound retry time`);
      assert.doesNotMatch(script, /--retry-all-errors/, `${label} should not waste retries on permanent 4xx responses`);

      const baseEnv = {
        APP_URL: "https://ecoai.example.test",
        ADMIN_ACCESS_KEY: "test-key",
        PATH: `${dir}:${process.env.PATH}`,
      };
      const failure = runWorkflowScript(script, {
        cwd: dir,
        env: {
          ...baseEnv,
          MOCK_CURL_EXIT: "22",
          MOCK_HTTP_STATUS: "401",
          MOCK_BODY: '{"success":false,"message":"admin key rejected"}',
        },
      });
      assert.equal(failure.status, 22, `${label} should preserve the curl failure status`);
      assert.match(failure.stdout, /HTTP status: 401/);
      assert.match(failure.stdout, /admin key rejected/);

      const success = runWorkflowScript(script, {
        cwd: dir,
        env: {
          ...baseEnv,
          MOCK_CURL_EXIT: "0",
          MOCK_HTTP_STATUS: "200",
          MOCK_BODY: '{"success":true}',
        },
      });
      assert.equal(success.status, 0, `${label} should accept a successful endpoint response; stderr=${success.stderr}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
