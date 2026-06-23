// Capytail v0 SkillSpector ingestion tests.
// Phase 3: blocking + write-boundary safety.
// RED first: every test below currently asserts behavior the production code
// does NOT yet guarantee. After GREEN lands, the same suite passes cleanly.
// Source-file immutability is asserted here too so that the whole Phase 3
// safety contract lives in one place.

import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  scanSkillForIngestion,
  type ScanDecision,
} from "../src/skill-ingestion.js";

// ---------------------------------------------------------------------------
// Fake scanner (shared style with Phase 1/2 tests). Writes a deterministic
// JSON report and exits with a configurable code so we can drive every
// policy branch.
// ---------------------------------------------------------------------------

const FAKE_SCANNER_SOURCE = `#!/usr/bin/env node
"use strict";
process.env.NODE_OPTIONS = "";
const fs = require("node:fs");
const args = process.argv.slice(2);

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
): Promise<{ scannerPath: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-p3-scanner-"));
  const scannerPath = join(root, "skillspector-fake.cjs");
  await writeFile(scannerPath, FAKE_SCANNER_SOURCE, "utf8");
  await chmod(scannerPath, 0o755);
  return { scannerPath, root };
}

function scannerEnv(spec: Record<string, unknown>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_SCANNER_SPEC: JSON.stringify(spec),
  };
}

async function makeSkillDirectoryFixture(
  name: string,
): Promise<{ root: string; skillDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-p3-skill-"));
  const skillDir = join(root, "skill-source");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `# ${name}\n\nPhase 3 fixture.\n`,
    "utf8",
  );
  await writeFile(
    join(skillDir, "helper.txt"),
    "phase 3 helper content",
    "utf8",
  );
  return { root, skillDir };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

interface IngestModule {
  ingestAcceptedSkill: (
    projectRoot: string,
    scan: ScanDecision,
    options: { skillPath: string; name?: string },
  ) => Promise<{
    status: string;
    skillName: string;
    skillPath?: string;
    auditReportPath?: string;
    reason?: string;
    risk?: { severity?: string; recommendation?: string; score?: number };
  }>;
}

async function getIngestModule(): Promise<IngestModule> {
  return (await import("../src/skill-ingestion.js")) as IngestModule;
}

async function runIngestOrThrow(
  projectRoot: string,
  scan: ScanDecision,
  options: { skillPath: string; name?: string },
): Promise<Awaited<ReturnType<IngestModule["ingestAcceptedSkill"]>>> {
  const mod = await getIngestModule();
  if (typeof mod.ingestAcceptedSkill !== "function") {
    throw new Error("ingestAcceptedSkill not yet exported");
  }
  return mod.ingestAcceptedSkill(projectRoot, scan, options);
}

// ---------------------------------------------------------------------------
// RED — CRITICAL / DO_NOT_INSTALL is blocked AND never copied.
// ---------------------------------------------------------------------------

test("phase3: CRITICAL DO_NOT_INSTALL scan is blocked and never copied", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 2,
    risk: { score: 95, severity: "CRITICAL", recommendation: "DO_NOT_INSTALL" },
    skillName: "evil-skill",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture("Evil Skill");
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p3-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await scanSkillForIngestion({
    skillPath: skill.skillDir,
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 2,
      risk: { score: 95, severity: "CRITICAL", recommendation: "DO_NOT_INSTALL" },
      skillName: "evil-skill",
    }),
  });
  assert.equal(scan.status, "blocked");

  const result = await runIngestOrThrow(projectRoot, scan, {
    skillPath: skill.skillDir,
  });
  assert.equal(result.status, "blocked");
  assert.ok(
    typeof result.reason === "string" && result.reason.length > 0,
    "blocked result must include a reason",
  );

  // No skill directory created under .capytail/skills.
  assert.equal(
    await pathExists(join(projectRoot, ".capytail", "skills", "evil-skill")),
    false,
    "blocked CRITICAL scan must not create a target skill directory",
  );
  // No audit report written.
  assert.equal(
    await pathExists(
      join(projectRoot, ".capytail", "skill-audit", "evil-skill.skillspector.json"),
    ),
    false,
    "blocked CRITICAL scan must not write an audit report",
  );
  // No config mutation.
  assert.equal(
    await pathExists(join(projectRoot, "capytail.config.json")),
    false,
    "blocked CRITICAL scan must not create capytail.config.json",
  );
});

// ---------------------------------------------------------------------------
// RED — MEDIUM without allowMedium is blocked AND never copied.
// ---------------------------------------------------------------------------

test("phase3: MEDIUM without allowMedium is blocked and never copied", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 35, severity: "MEDIUM", recommendation: "REVIEW" },
    skillName: "risky-skill",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture("Risky Skill");
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p3-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await scanSkillForIngestion({
    skillPath: skill.skillDir,
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 35, severity: "MEDIUM", recommendation: "REVIEW" },
      skillName: "risky-skill",
    }),
  });
  assert.equal(scan.status, "blocked");

  const result = await runIngestOrThrow(projectRoot, scan, {
    skillPath: skill.skillDir,
  });
  assert.equal(result.status, "blocked");

  assert.equal(
    await pathExists(join(projectRoot, ".capytail", "skills", "risky-skill")),
    false,
    "MEDIUM without allowMedium must not create a target skill directory",
  );
  assert.equal(
    await pathExists(
      join(projectRoot, ".capytail", "skill-audit", "risky-skill.skillspector.json"),
    ),
    false,
    "MEDIUM without allowMedium must not write an audit report",
  );
  assert.equal(
    await pathExists(join(projectRoot, "capytail.config.json")),
    false,
    "MEDIUM without allowMedium must not create capytail.config.json",
  );
});

// ---------------------------------------------------------------------------
// RED — MEDIUM WITH allowMedium is accepted (allow path stays intact).
// ---------------------------------------------------------------------------

test("phase3: MEDIUM with allowMedium=true is accepted and copied", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 35, severity: "MEDIUM", recommendation: "REVIEW" },
    skillName: "medium-override-skill",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture("Medium Override Skill");
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p3-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await scanSkillForIngestion({
    skillPath: skill.skillDir,
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 35, severity: "MEDIUM", recommendation: "REVIEW" },
      skillName: "medium-override-skill",
    }),
    allowMedium: true,
  });
  assert.equal(scan.status, "allowed");

  const result = await runIngestOrThrow(projectRoot, scan, {
    skillPath: skill.skillDir,
  });
  assert.equal(result.status, "added");
  assert.equal(result.skillName, "medium-override-skill");
  assert.equal(
    await pathExists(
      join(projectRoot, ".capytail", "skills", "medium-override-skill"),
    ),
    true,
    "MEDIUM with allowMedium must create a target skill directory",
  );
});

// ---------------------------------------------------------------------------
// RED — Missing scanner fails closed without ANY side effects.
// ---------------------------------------------------------------------------

test("phase3: missing scanner fails closed and never writes project files", async (t) => {
  const skill = await makeSkillDirectoryFixture("Phantom Skill");
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p3-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const scan = await scanSkillForIngestion({
    skillPath: skill.skillDir,
    skillspectorPath: "/definitely/not/a/real/scanner-binary-xyz-p3",
    env: process.env,
  });
  assert.equal(scan.status, "blocked");
  assert.ok(typeof scan.reason === "string" && scan.reason.length > 0);

  // ingestAcceptedSkill on a blocked scan must be a no-op.
  const result = await runIngestOrThrow(projectRoot, scan, {
    skillPath: skill.skillDir,
  });
  assert.equal(result.status, "blocked");

  assert.equal(
    await pathExists(join(projectRoot, ".capytail")),
    false,
    "missing scanner must not create .capytail under the project root",
  );
  assert.equal(
    await pathExists(join(projectRoot, "capytail.config.json")),
    false,
    "missing scanner must not create capytail.config.json",
  );
});

// ---------------------------------------------------------------------------
// RED — Source skill files are not modified by ingestion.
// (Belt-and-suspenders reassertion in Phase 3; Phase 2 covers the same
// invariant from the ingestion module's perspective.)
// ---------------------------------------------------------------------------

test("phase3: source skill files are not modified by ingestion", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "immutable-source",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const skill = await makeSkillDirectoryFixture("Immutable Source");
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const projectRoot = await mkdtemp(join(tmpdir(), "capytail-p3-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));

  const beforeSkill = await readFile(join(skill.skillDir, "SKILL.md"), "utf8");
  const beforeHelper = await readFile(join(skill.skillDir, "helper.txt"), "utf8");
  const beforeStat = await stat(skill.skillDir);

  const scan = await scanSkillForIngestion({
    skillPath: skill.skillDir,
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "immutable-source",
    }),
  });
  await runIngestOrThrow(projectRoot, scan, { skillPath: skill.skillDir });

  const afterSkill = await readFile(join(skill.skillDir, "SKILL.md"), "utf8");
  const afterHelper = await readFile(join(skill.skillDir, "helper.txt"), "utf8");
  const afterStat = await stat(skill.skillDir);
  assert.equal(afterSkill, beforeSkill, "source SKILL.md must not change");
  assert.equal(afterHelper, beforeHelper, "source helper must not change");
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "source mtime must not change");
});

// ---------------------------------------------------------------------------
// TRIANGULATE — path-safety: refuse URL-like and empty/missing local paths.
// These must be refused BEFORE the scanner is invoked.
// ---------------------------------------------------------------------------

test("phase3: refuses http: skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  // We use the real fake-scanner path so the test would catch a regression
  // where URL paths slip through into execFile.
  const decision = await scanSkillForIngestion({
    skillPath: "http://example.com/skills/evil.md",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
  assert.ok(
    typeof decision.reason === "string" &&
      decision.reason.toLowerCase().includes("path"),
    "URL-like skill path must be refused with a path-related reason",
  );
});

test("phase3: refuses https: skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: "https://example.com/skills/evil.md",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
  assert.ok(typeof decision.reason === "string" && decision.reason.length > 0);
});

test("phase3: refuses git: skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: "git:github.com/user/repo.git",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
});

test("phase3: refuses ssh: skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: "ssh://git@github.com/user/repo.git",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
});

test("phase3: refuses empty skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: "",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
  assert.ok(typeof decision.reason === "string" && decision.reason.length > 0);
});

test("phase3: refuses missing local skill paths", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
    skillName: "should-never-run",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: "/definitely/not/a/real/skill/path/that/does/not/exist-xyz",
    skillspectorPath: scanner.scannerPath,
    env: scannerEnv({
      exitCode: 0,
      risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
      skillName: "should-never-run",
    }),
  });
  assert.equal(decision.status, "blocked");
  assert.ok(typeof decision.reason === "string" && decision.reason.length > 0);
});