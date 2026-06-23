// Capytail v0 SkillSpector scan adapter tests.
// Phase 1: scanner invocation + risk JSON parsing + policy enforcement.
// No file copy, no config mutation in this phase.

import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  scanSkillForIngestion,
  type ScanIngestionOptions,
} from "../src/skill-ingestion.js";

// ---------------------------------------------------------------------------
// Fake SkillSpector scanner builders.
//
// Real SkillSpector is not required for unit tests. These scripts:
//   - verify the invocation argument shape (scan, candidate, --no-llm,
//     --format json, --output <report>),
//   - write a deterministic JSON report to --output,
//   - exit with a configured code so we can exercise the parse-even-on-
//     non-zero path.
// ---------------------------------------------------------------------------

type FakeScannerSpec = {
  /** Exit code the fake scanner should return. */
  exitCode: number;
  /** Risk assessment object written into the JSON report. */
  risk: {
    score: number;
    severity: string;
    recommendation: string;
  };
  /** Issues array written into the JSON report. */
  issues?: Array<Record<string, unknown>>;
  /** Optional skill name to embed in the report. */
  skillName?: string;
  /**
   * If true, do not write the JSON report (simulates missing output file).
   * Ignored when `malformedJson` is also true.
   */
  omitReport?: boolean;
  /** If true, write syntactically invalid JSON to the output path. */
  malformedJson?: boolean;
};

// ponytail: CommonJS so require() works in the bare-temp-dir shebang script.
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
  skill: { name: spec.skillName || "fake-skill" },
  risk_assessment: spec.risk,
  issues: spec.issues || [],
};

if (spec.omitReport) {
  process.exit(typeof spec.exitCode === "number" ? spec.exitCode : 1);
}

const payload = spec.malformedJson ? "{not-json" : JSON.stringify(report);
fs.writeFileSync(outputPath, payload);
process.exit(typeof spec.exitCode === "number" ? spec.exitCode : 0);
`;

async function writeFakeScanner(spec: FakeScannerSpec): Promise<{
  scannerPath: string;
  root: string;
  invocationLogPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "capytail-scanner-"));
  // ponytail: .cjs forces CommonJS so require() works in a bare temp dir.
  const scannerPath = join(root, "skillspector-fake.cjs");
  await writeFile(scannerPath, FAKE_SCANNER_SOURCE, "utf8");
  await chmod(scannerPath, 0o755);
  const invocationLogPath = join(root, "invocations.log");
  await writeFile(
    join(root, "spec.json"),
    JSON.stringify(spec),
    "utf8",
  );
  return { scannerPath, root, invocationLogPath };
}

function scannerEnv(
  spec: FakeScannerSpec,
  invocationLogPath: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_SCANNER_SPEC: JSON.stringify(spec),
    SCANNER_INVOCATION_LOG: invocationLogPath,
  };
}

async function makeSkillFixture(): Promise<{ root: string; skillPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "capytail-skill-"));
  const skillPath = join(root, "SKILL.md");
  await writeFile(
    skillPath,
    "# Example Skill\n\nUsed by tests.\n",
    "utf8",
  );
  return { root, skillPath };
}

function baseOptions(
  scannerPath: string,
  skillPath: string,
  env: NodeJS.ProcessEnv,
  overrides: Partial<ScanIngestionOptions> = {},
): ScanIngestionOptions {
  return {
    skillPath,
    skillspectorPath: scannerPath,
    env,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Argument-shape contract.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion invokes skillspector with scan <path> --no-llm --format json --output <report>", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 5, severity: "LOW", recommendation: "INSTALL" },
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  const { readFile } = await import("node:fs/promises");
  const logRaw = await readFile(scanner.invocationLogPath, "utf8");
  const args = JSON.parse(logRaw) as string[];
  // First two tokens must be `scan <candidate>`.
  assert.equal(args[0], "scan", "scanner must receive 'scan' verb first");
  assert.equal(args[1], skill.skillPath, "scanner must receive candidate path second");
  assert.ok(args.includes("--no-llm"), "scanner must receive --no-llm flag");
  assert.ok(args.includes("--format"), "scanner must receive --format flag");
  const formatIdx = args.indexOf("--format");
  assert.equal(args[formatIdx + 1], "json", "--format must be 'json'");
  assert.ok(args.includes("--output"), "scanner must receive --output flag");
  const outputIdx = args.indexOf("--output");
  assert.ok(
    typeof args[outputIdx + 1] === "string" &&
      args[outputIdx + 1]!.length > 0,
    "--output must be followed by a report path",
  );
});

// ---------------------------------------------------------------------------
// Policy: LOW risk allow path.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion: LOW score <=20 with INSTALL recommendation returns allowed", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 12, severity: "low", recommendation: "INSTALL" },
    skillName: "low-risk-skill",
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 12, severity: "low", recommendation: "INSTALL" },
          skillName: "low-risk-skill",
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "allowed");
  assert.equal(decision.skillName, "low-risk-skill");
  assert.equal(decision.risk.severity, "low");
  assert.equal(decision.risk.score, 12);
  assert.equal(decision.risk.recommendation, "INSTALL");
  assert.ok(typeof decision.auditReportPath === "string");
});

// ---------------------------------------------------------------------------
// Policy: MEDIUM risk gating.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion: MEDIUM score <=50 without allowMedium is blocked", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 40, severity: "medium", recommendation: "REVIEW" },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 40, severity: "medium", recommendation: "REVIEW" },
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
  assert.ok(
    typeof decision.reason === "string" && decision.reason.length > 0,
    "MEDIUM without allowMedium must include a reason",
  );
});

test("scanSkillForIngestion: MEDIUM score <=50 with allowMedium=true is allowed", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 40, severity: "MEDIUM", recommendation: "REVIEW" },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 40, severity: "MEDIUM", recommendation: "REVIEW" },
        },
        scanner.invocationLogPath,
      ),
      { allowMedium: true },
    ),
  );

  assert.equal(decision.status, "allowed");
  assert.equal(decision.risk.severity, "medium");
});

// ---------------------------------------------------------------------------
// Policy: high-risk hard-blocks.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion: HIGH severity is blocked regardless of score", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 15, severity: "HIGH", recommendation: "REVIEW" },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 15, severity: "HIGH", recommendation: "REVIEW" },
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
});

test("scanSkillForIngestion: CRITICAL severity with DO_NOT_INSTALL is blocked", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 95, severity: "CRITICAL", recommendation: "DO_NOT_INSTALL" },
    issues: [
      {
        id: "MAL-001",
        category: "prompt-injection",
        severity: "critical",
        file: "SKILL.md",
        startLine: 1,
        explanation: "Hidden instruction detected.",
      },
    ],
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: {
            score: 95,
            severity: "CRITICAL",
            recommendation: "DO_NOT_INSTALL",
          },
          issues: [
            {
              id: "MAL-001",
              category: "prompt-injection",
              severity: "critical",
              file: "SKILL.md",
              startLine: 1,
              explanation: "Hidden instruction detected.",
            },
          ],
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
  assert.equal(decision.risk.severity, "critical");
  assert.equal(decision.risk.recommendation, "DO_NOT_INSTALL");
  assert.ok(decision.issues.length >= 1);
  assert.equal(decision.issues[0]?.id, "MAL-001");
});

test("scanSkillForIngestion: score > 50 is blocked even when severity is LOW", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 60, severity: "LOW", recommendation: "REVIEW" },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 60, severity: "LOW", recommendation: "REVIEW" },
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
});

// ---------------------------------------------------------------------------
// TRIANGULATE: malicious non-zero exit must still parse the JSON report.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion: non-zero exit with parseable JSON returns blocked (no crash)", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 2,
    risk: {
      score: 90,
      severity: "CRITICAL",
      recommendation: "DO_NOT_INSTALL",
    },
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 2,
          risk: {
            score: 90,
            severity: "CRITICAL",
            recommendation: "DO_NOT_INSTALL",
          },
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
  assert.equal(decision.risk.severity, "critical");
  assert.equal(decision.risk.recommendation, "DO_NOT_INSTALL");
  assert.equal(decision.risk.score, 90);
});

// ---------------------------------------------------------------------------
// Fail-closed: missing scanner, missing report, unparseable JSON.
// ---------------------------------------------------------------------------

test("scanSkillForIngestion: missing scanner executable fails closed without writing", async (t) => {
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion({
    skillPath: skill.skillPath,
    skillspectorPath: "/definitely/not/a/real/scanner-binary-xyz",
    env: process.env,
  });

  assert.equal(decision.status, "blocked");
  assert.ok(
    typeof decision.reason === "string" && decision.reason.length > 0,
    "missing scanner must surface a reason",
  );
});

test("scanSkillForIngestion: non-zero exit with no report file fails closed", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 1,
    risk: { score: 0, severity: "LOW", recommendation: "INSTALL" },
    omitReport: true,
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 1,
          risk: { score: 0, severity: "LOW", recommendation: "INSTALL" },
          omitReport: true,
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
  assert.ok(
    typeof decision.reason === "string" && decision.reason.length > 0,
    "missing report must surface a reason",
  );
});

test("scanSkillForIngestion: unparseable JSON report fails closed", async (t) => {
  const scanner = await writeFakeScanner({
    exitCode: 0,
    risk: { score: 0, severity: "LOW", recommendation: "INSTALL" },
    malformedJson: true,
  });
  t.after(() => rm(scanner.root, { recursive: true, force: true }));
  const skill = await makeSkillFixture();
  t.after(() => rm(skill.root, { recursive: true, force: true }));

  const decision = await scanSkillForIngestion(
    baseOptions(
      scanner.scannerPath,
      skill.skillPath,
      scannerEnv(
        {
          exitCode: 0,
          risk: { score: 0, severity: "LOW", recommendation: "INSTALL" },
          malformedJson: true,
        },
        scanner.invocationLogPath,
      ),
    ),
  );

  assert.equal(decision.status, "blocked");
  assert.ok(
    typeof decision.reason === "string" && decision.reason.length > 0,
    "unparseable JSON must surface a reason",
  );
});
