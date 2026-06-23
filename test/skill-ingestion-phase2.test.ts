// Capytail v0 SkillSpector ingestion tests.
// Phase 2: copy accepted skill into .capytail/skills, store audit report,
// ensure capytail.config.json includes .capytail/skills in skillRoots, and
// the new skill is visible in listCapabilities. Strict TDD: this file
// defines RED before GREEN implementation lands.

import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  scanSkillForIngestion,
  type ScanDecision,
} from "../src/skill-ingestion.js";
import { listCapabilities } from "../src/router.js";

// ---------------------------------------------------------------------------
// Fake scanner + skill fixtures (shared style with Phase 1 tests).
// ---------------------------------------------------------------------------

const FAKE_SCANNER_SOURCE = `#!/usr/bin/env node
"use strict";
process.env.NODE_OPTIONS = "";
const fs = require("node:fs");
const args = process.argv.slice(2);

fs.writeFileSync(
  process.env.SCANNER_INVOCATION_LOG || "/tmp/scanner-invocation.log",
  JSON.stringify(args),
);

const outputIdx = args.indexOf("--output");
if (outputIdx === -1 || outputIdx === args.length - 1) {
  process.stderr.write("missing --output\\n");
  process.exit(64);
}
const outputPath = args[outputIdx + 1];

let spec = {};
try {
  spec = JSON.parse(process.env.FAKE_SCANNER_SPEC || "{}");
} catch (_e) {
  process.exit(65);
}

const report = {
  skill: { name: spec.skillName || "scanned-skill" },
  risk_assessment: spec.risk,
  issues: spec.issues || [],
};

if (spec.omitReport) {
  process.exit(typeof spec.exitCode === "number" ? spec.exitCode : 1);
}

fs.writeFileSync(outputPath, JSON.stringify(report));
process.exit(typeof spec.exitCode === "number" ? spec.exitCode : 0);
`;

async function writeFakeScanner(
  spec: Record<string, unknown>,
): Promise<{ scannerPath: string; root: string; invocationLogPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-p2-scanner-"));
  const scannerPath = join(root, "skillspector-fake.cjs");
  await writeFile(scannerPath, FAKE_SCANNER_SOURCE, "utf8");
  await chmod(scannerPath, 0o755);
  const invocationLogPath = join(root, "invocations.log");
  return { scannerPath, root, invocationLogPath };
}

function scannerEnv(
  spec: Record<string, unknown>,
  invocationLogPath: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_SCANNER_SPEC: JSON.stringify(spec),
    SCANNER_INVOCATION_LOG: invocationLogPath,
  };
}

async function makeSkillDirectoryFixture(
  name: string,
  description: string,
): Promise<{ root: string; skillDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-p2-skill-"));
  const skillDir = join(root, "skill-source");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `# ${name}\n\n${description}\n`,
    "utf8",
  );
  await writeFile(
    join(skillDir, "helper.txt"),
    "helper content for ingestion tests",
    "utf8",
  );
  return { root, skillDir };
}

async function makeSkillFileFixture(
  name: string,
  description: string,
): Promise<{ root: string; skillPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-p2-skill-"));
  const skillPath = join(root, "SKILL.md");
  await writeFile(
    skillPath,
    `# ${name}\n\n${description}\n`,
    "utf8",
  );
  return { root, skillPath };
}

async function runScan(
  scannerPath: string,
  invocationLogPath: string,
  skillPath: string,
  spec: Record<string, unknown>,
): Promise<ScanDecision> {
  return scanSkillForIngestion({
    skillPath,
    skillspectorPath: scannerPath,
    env: scannerEnv(spec, invocationLogPath),
  });
}

// ---------------------------------------------------------------------------
// Helper: drive scan and inline-ingest the skill (skips MCP layer).
// Phase 2 ships a new module-level `ingestAcceptedSkill` exposed via the
// package barrel; tests import it directly until the MCP wiring lands.
// ---------------------------------------------------------------------------

async function ingestAcceptedSkillDirect(
  projectRoot: string,
  scan: ScanDecision,
  options: { skillPath: string; name?: string },
): Promise<unknown> {
  const mod = (await import("../src/skill-ingestion.js")) as {
    ingestAcceptedSkill?: (
      projectRoot: string,
      scan: ScanDecision,
      options: { skillPath: string; name?: string },
    ) => Promise<unknown>;
  };
  if (typeof mod.ingestAcceptedSkill !== "function") {
    throw new Error(
      "ingestAcceptedSkill not yet exported from src/skill-ingestion.js",
    );
  }
  return mod.ingestAcceptedSkill(projectRoot, scan, options);
}

// ---------------------------------------------------------------------------
// RED — directory input flow.
// ---------------------------------------------------------------------------

test("phase2: accepted directory skill is copied into .capytail/skills/<name>", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  assert.equal(scan.status, "allowed");

  const result = (await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  })) as {
    status: string;
    skillName: string;
    skillPath: string;
    auditReportPath: string;
  };

  assert.equal(result.status, "added");
  assert.equal(result.skillName, "pdf-rotate");
  assert.equal(
    result.skillPath,
    join(projectRoot, ".capytail", "skills", "pdf-rotate"),
  );

  const copiedSkill = await readFile(
    join(projectRoot, ".capytail", "skills", "pdf-rotate", "SKILL.md"),
    "utf8",
  );
  assert.ok(
    copiedSkill.includes("Pdf Rotate"),
    "SKILL.md must be copied into target directory",
  );
  const copiedHelper = await readFile(
    join(projectRoot, ".capytail", "skills", "pdf-rotate", "helper.txt"),
    "utf8",
  );
  assert.equal(copiedHelper, "helper content for ingestion tests");
});

test("phase2: accepted skill writes audit report under .capytail/skill-audit/<name>.skillspector.json", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  assert.equal(scan.status, "allowed");

  const result = (await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  })) as { auditReportPath: string; status: string };

  assert.equal(result.status, "added");
  assert.equal(
    result.auditReportPath,
    join(
      projectRoot,
      ".capytail",
      "skill-audit",
      "pdf-rotate.skillspector.json",
    ),
  );

  const auditRaw = await readFile(result.auditReportPath, "utf8");
  const audit = JSON.parse(auditRaw) as {
    skill?: { name?: string };
    risk_assessment?: { severity?: string };
  };
  assert.equal(audit.skill?.name, "pdf-rotate");
  assert.equal(audit.risk_assessment?.severity, "low");
});

test("phase2: capytail.config.json is created with .capytail/skills as a skill root", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  assert.equal(scan.status, "allowed");

  await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  });

  const configRaw = await readFile(
    join(projectRoot, "capytail.config.json"),
    "utf8",
  );
  const config = JSON.parse(configRaw) as {
    sources?: { skillRoots?: string[] };
    bypassAlwaysOn?: unknown[];
  };
  assert.ok(
    Array.isArray(config.sources?.skillRoots),
    "config.sources.skillRoots must be an array",
  );
  assert.ok(
    config.sources!.skillRoots!.includes(".capytail/skills"),
    "config.sources.skillRoots must include .capytail/skills",
  );
});

test("phase2: existing capytail.config.json is preserved while adding .capytail/skills", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  // Existing config must keep its skillRoots and bypassAlwaysOn entries.
  const existing = {
    sources: {
      skillRoots: ["skills"],
      skillRegistryFiles: [".atl/skill-registry.md"],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [
      { id: "lumen", reason: "context reducer" },
      { id: "context-mode", reason: "context reducer" },
    ],
  };
  await writeFile(
    join(projectRoot, "capytail.config.json"),
    JSON.stringify(existing, null, 2),
    "utf8",
  );

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  assert.equal(scan.status, "allowed");

  await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  });

  const configRaw = await readFile(
    join(projectRoot, "capytail.config.json"),
    "utf8",
  );
  const config = JSON.parse(configRaw) as {
    sources?: { skillRoots?: string[] };
    bypassAlwaysOn?: Array<{ id: string }>;
  };
  assert.ok(config.sources?.skillRoots?.includes("skills"));
  assert.ok(config.sources?.skillRoots?.includes(".capytail/skills"));
  const bypassIds = (config.bypassAlwaysOn ?? []).map((b) => b.id);
  assert.ok(bypassIds.includes("lumen"));
  assert.ok(bypassIds.includes("context-mode"));
});

test("phase2: listCapabilities surfaces the accepted skill after ingestion", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  assert.equal(scan.status, "allowed");

  await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  });

  const list = await listCapabilities({ projectRoot });
  const match = list.capabilities.find(
    (c) => c.kind === "skill" && c.name.toLowerCase() === "pdf rotate",
  );
  assert.ok(match, "listCapabilities must include the ingested skill");
  assert.equal(match!.source.scope, "project");
  assert.equal(match!.status, "routable");
});

// ---------------------------------------------------------------------------
// No-overwrite refusal.
// ---------------------------------------------------------------------------

test("phase2: refuses to overwrite an existing skill target", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "pdf-rotate",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Pdf Rotate",
    "Rotate PDF pages safely.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  // First ingestion succeeds.
  const scan1 = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  await ingestAcceptedSkillDirect(projectRoot, scan1, {
    skillPath: skill.skillDir,
  });

  // Tamper the target so we can detect overwrite.
  const sentinel = "sentinel-marker-do-not-overwrite";
  await writeFile(
    join(projectRoot, ".capytail", "skills", "pdf-rotate", "marker.txt"),
    sentinel,
    "utf8",
  );

  // Second ingestion must refuse and report target_exists.
  const scan2 = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "pdf-rotate",
    },
  );
  const second = (await ingestAcceptedSkillDirect(projectRoot, scan2, {
    skillPath: skill.skillDir,
  })) as { status: string; reason?: string };

  assert.equal(second.status, "blocked");
  assert.ok(
    typeof second.reason === "string" && second.reason.includes("target"),
    `expected target-exists refusal reason, got ${String(second.reason)}`,
  );

  // The sentinel must still be present (no overwrite happened).
  const stillThere = await readFile(
    join(projectRoot, ".capytail", "skills", "pdf-rotate", "marker.txt"),
    "utf8",
  );
  assert.equal(stillThere, sentinel);
});

// ---------------------------------------------------------------------------
// TRIANGULATE — single SKILL.md file input.
// ---------------------------------------------------------------------------

test("phase2: SKILL.md file input is copied as target SKILL.md (TRIANGULATE)", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "single-file-skill",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillFileFixture(
    "Single File Skill",
    "A skill provided as a single SKILL.md file.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillPath,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "single-file-skill",
    },
  );
  assert.equal(scan.status, "allowed");

  const result = (await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillPath,
  })) as {
    status: string;
    skillName: string;
    skillPath: string;
  };

  assert.equal(result.status, "added");
  // Name comes from report.skill.name ("single-file-skill"), normalized.
  assert.equal(result.skillName, "single-file-skill");
  assert.equal(
    result.skillPath,
    join(projectRoot, ".capytail", "skills", "single-file-skill"),
  );

  const copied = await readFile(
    join(projectRoot, ".capytail", "skills", "single-file-skill", "SKILL.md"),
    "utf8",
  );
  assert.ok(
    copied.includes("Single File Skill"),
    "SKILL.md must be copied as target SKILL.md",
  );
});

// ---------------------------------------------------------------------------
// Explicit name override.
// ---------------------------------------------------------------------------

test("phase2: explicit name parameter overrides report skill name", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "report-name",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Whatever Heading",
    "desc",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "report-name",
    },
  );

  const result = (await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
    name: "My Custom Skill",
  })) as { status: string; skillName: string };

  assert.equal(result.status, "added");
  assert.equal(result.skillName, "my-custom-skill");
});

// ---------------------------------------------------------------------------
// Source skill must not be modified.
// ---------------------------------------------------------------------------

test("phase2: source skill files are not modified by ingestion", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "immutable-source",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture(
    "Immutable Source",
    "Source files must remain untouched.",
  );
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p2-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await runScan(
    scanner.scannerPath,
    scanner.invocationLogPath,
    skill.skillDir,
    {
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "immutable-source",
    },
  );

  const beforeSkill = await readFile(
    join(skill.skillDir, "SKILL.md"),
    "utf8",
  );
  const beforeHelper = await readFile(
    join(skill.skillDir, "helper.txt"),
    "utf8",
  );

  await ingestAcceptedSkillDirect(projectRoot, scan, {
    skillPath: skill.skillDir,
  });

  const afterSkill = await readFile(
    join(skill.skillDir, "SKILL.md"),
    "utf8",
  );
  const afterHelper = await readFile(
    join(skill.skillDir, "helper.txt"),
    "utf8",
  );
  assert.equal(afterSkill, beforeSkill);
  assert.equal(afterHelper, beforeHelper);
});