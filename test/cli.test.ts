// Capytail CLI tests.
// The CLI is the local admin surface; MCP stays read-only.

import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCapytailCli } from "../src/cli.js";

async function writeDefaultScanner(
  home: string,
  report: { name: string; score: number; severity: string; recommendation: string; exitCode?: number },
): Promise<{ scannerPath: string; markerPath: string }> {
  const scannerPath = join(
    home,
    ".pi",
    "agent",
    "tools",
    "skillspector",
    ".venv",
    "bin",
    "skillspector",
  );
  const markerPath = join(home, "scanner-ran.txt");
  await mkdir(join(scannerPath, ".."), { recursive: true });
  await writeFile(
    scannerPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(args));
const out = args[args.indexOf("--output") + 1];
fs.writeFileSync(out, JSON.stringify({
  skill: { name: ${JSON.stringify(report.name)} },
  risk_assessment: {
    score: ${report.score},
    severity: ${JSON.stringify(report.severity)},
    recommendation: ${JSON.stringify(report.recommendation)}
  },
  issues: []
}));
process.exit(${report.exitCode ?? 0});
`,
    "utf8",
  );
  await chmod(scannerPath, 0o755);
  return { scannerPath, markerPath };
}

async function makeSkill(root: string): Promise<string> {
  const skillDir = join(root, "source-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# CLI Skill\n\nAdded by CLI test.\n", "utf8");
  return skillDir;
}

test("cli: mcp subcommand starts the MCP server through injected starter", async () => {
  let started = false;
  const code = await runCapytailCli(["mcp"], {
    startMcp: async () => {
      started = true;
    },
    stdout: () => {},
    stderr: () => {},
  });

  assert.equal(code, 0);
  assert.equal(started, true);
});

test("cli: add-skill uses fixed default SkillSpector path under HOME and ingests allowed skills", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "capytail-cli-"));
  const home = join(root, "home");
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  const skillDir = await makeSkill(root);
  const { markerPath } = await writeDefaultScanner(home, {
    name: "cli-skill",
    score: 0,
    severity: "LOW",
    recommendation: "SAFE",
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let stdout = "";
  const code = await runCapytailCli(
    ["add-skill", skillDir, "--project-root", projectRoot],
    {
      env: { ...process.env, HOME: home },
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => {},
    },
  );

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as { status?: string; skillName?: string; skillPath?: string };
  assert.equal(parsed.status, "added");
  assert.equal(parsed.skillName, "cli-skill");
  assert.equal(parsed.skillPath, join(projectRoot, ".capytail", "skills", "cli-skill"));
  assert.ok((await readFile(markerPath, "utf8")).includes("--no-llm"));
  const copied = await readFile(join(projectRoot, ".capytail", "skills", "cli-skill", "SKILL.md"), "utf8");
  assert.match(copied, /^aliases: cli-skill$/m);
  assert.match(copied, /^triggers: .*cli.*skill/m);
  assert.match(copied, /^use_when: .*cli.*skill/m);

  const config = JSON.parse(await readFile(join(projectRoot, "capytail.config.json"), "utf8")) as {
    graph?: { projectId?: string; edges?: { from?: string; relation?: string; to?: string }[] };
  };
  assert.ok(config.graph?.projectId);
  assert.ok(config.graph?.edges?.some(
    (edge) =>
      edge.from === config.graph?.projectId &&
      edge.relation === "project_has_skill" &&
      edge.to === "skill:project:cli-skill",
  ));
});

test("cli: add-skill reports blocked scans without copying", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "capytail-cli-blocked-"));
  const home = join(root, "home");
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  const skillDir = await makeSkill(root);
  await writeDefaultScanner(home, {
    name: "blocked-skill",
    score: 99,
    severity: "CRITICAL",
    recommendation: "DO_NOT_INSTALL",
    exitCode: 2,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let stdout = "";
  const code = await runCapytailCli(
    ["add-skill", skillDir, "--project-root", projectRoot],
    {
      env: { ...process.env, HOME: home },
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => {},
    },
  );

  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as { status?: string; reason?: string };
  assert.equal(parsed.status, "blocked");
  assert.equal(parsed.reason, "severity_critical_blocked");
  await assert.rejects(() => readFile(join(projectRoot, ".capytail", "skills", "blocked-skill", "SKILL.md"), "utf8"));
});

test("cli: add-skill refuses caller-provided skillspector path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "capytail-cli-refuse-"));
  const skillDir = await makeSkill(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  let stderr = "";
  const code = await runCapytailCli(
    ["add-skill", skillDir, "--skillspector-path", join(root, "fake")],
    {
      env: { ...process.env, HOME: join(root, "home") },
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );

  assert.equal(code, 64);
  assert.match(stderr, /skillspector-path/);
});
