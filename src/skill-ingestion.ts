// Capytail v0 SkillSpector scan adapter.
// Phase 1: invoke SkillSpector with execFile/argument array, parse the JSON
// risk report, and apply the design's allow/block policy.
// Phase 2: copy accepted skill into .capytail/skills, store audit report,
// and ensure capytail.config.json registers .capytail/skills as a skill root.
// NO remote URL ingestion, NO LLM scans, NO dependency installs, NO client
// config writes, NO skill execution.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { normalizeId } from "./discovery.js";

const execFileAsync = promisify(execFile);

export interface ScanIngestionOptions {
  /** Local skill directory or SKILL.md path. */
  skillPath: string;
  /** Absolute path to the SkillSpector executable (or fake scanner). */
  skillspectorPath: string;
  /** Optional override for the MEDIUM-risk override flag. */
  allowMedium?: boolean;
  /**
   * Environment for the scanner subprocess. Tests inject their own env to
   * drive fake scanners. Defaults to the current process env when omitted.
   */
  env?: NodeJS.ProcessEnv;
  /** Optional working directory for the scanner subprocess. */
  cwd?: string;
}

export interface ScanRisk {
  score: number;
  severity: string;
  recommendation: string;
}

export interface ScanIssue {
  id?: string;
  category?: string;
  severity?: string;
  file?: string;
  startLine?: number;
  explanation?: string;
}

/**
 * Phase 1 scan decision. Distinct from the public MCP result so we can
 * expose `status: 'allowed' | 'blocked'` here without faking a Phase 2
 * "added" outcome. The MCP handler maps `allowed` → public
 * `status: 'blocked'` + `reason: 'copy_not_implemented'` until Phase 2.
 */
export interface ScanDecision {
  status: "allowed" | "blocked";
  skillName: string;
  risk: ScanRisk;
  issues: ScanIssue[];
  /** Absolute path to the JSON report file written by the scanner. */
  auditReportPath?: string;
  /** Free-form reason for blocked decisions (used by MCP output). */
  reason?: string;
}

export interface IngestAcceptedSkillResult {
  status: "added" | "blocked";
  skillName: string;
  skillPath?: string;
  auditReportPath?: string;
  risk: ScanRisk;
  issues: ScanIssue[];
  reason?: string;
}

interface RawSkillSpectorReport {
  skill?: { name?: string };
  risk_assessment?: {
    score?: unknown;
    severity?: unknown;
    recommendation?: unknown;
  };
  issues?: unknown;
}

// ---------------------------------------------------------------------------
// Public entrypoint.
// ---------------------------------------------------------------------------

export async function scanSkillForIngestion(
  options: ScanIngestionOptions,
): Promise<ScanDecision> {
  if (!options || typeof options !== "object") {
    return failClosed("invalid_options", "", emptyRisk());
  }
  if (
    typeof options.skillspectorPath !== "string" ||
    options.skillspectorPath.length === 0
  ) {
    return failClosed("scanner_path_missing", "", emptyRisk());
  }
  if (typeof options.skillPath !== "string" || options.skillPath.length === 0) {
    return failClosed("skill_path_missing", "", emptyRisk());
  }
  if (isUrlLikeSkillPath(options.skillPath)) {
    return failClosed("skill_path_not_local", "", emptyRisk());
  }
  if (!(await exists(options.skillPath))) {
    return failClosed("skill_path_missing", "", emptyRisk());
  }

  const reportDir = await mkTmpReportDir();
  const auditReportPath = join(reportDir, "report.skillspector.json");

  let execError: { code?: number | string; signal?: string } | null = null;
  try {
    await execFileAsync(
      options.skillspectorPath,
      [
        "scan",
        options.skillPath,
        "--no-llm",
        "--format",
        "json",
        "--output",
        auditReportPath,
      ],
      {
        env: options.env ?? process.env,
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
    );
  } catch (err) {
    // SkillSpector exits non-zero on findings; that's normal. Capture code
    // and continue — we still want to parse the JSON report when one exists.
    execError = err as { code?: number | string; signal?: string };
  }

  let raw: string;
  try {
    raw = await readFile(auditReportPath, "utf8");
  } catch {
    return failClosed(
      execError ? "scanner_exit_no_report" : "scanner_report_missing",
      "",
      emptyRisk(),
    );
  }

  let parsed: RawSkillSpectorReport;
  try {
    parsed = JSON.parse(raw) as RawSkillSpectorReport;
  } catch {
    return failClosed("scanner_report_unparseable", "", emptyRisk());
  }

  const risk = parseRisk(parsed.risk_assessment);
  const issues = parseIssues(parsed.issues);
  const skillName =
    typeof parsed.skill?.name === "string" && parsed.skill.name.length > 0
      ? parsed.skill.name
      : "scanned-skill";

  const decision = applyPolicy(risk, options.allowMedium === true);
  if (decision === "allowed") {
    return {
      status: "allowed",
      skillName,
      risk,
      issues,
      auditReportPath,
    };
  }

  const reason = blockReason(risk, options.allowMedium === true);
  return {
    status: "blocked",
    skillName,
    risk,
    issues,
    auditReportPath,
    reason,
  };
}

export async function ingestAcceptedSkill(
  projectRoot: string,
  scan: ScanDecision,
  options: { skillPath: string; name?: string },
): Promise<IngestAcceptedSkillResult> {
  if (scan.status !== "allowed") {
    return { ...scan, status: "blocked" };
  }

  const skillName = normalizeId(
    options.name?.trim() || scan.skillName || await nameFromSkillPath(options.skillPath),
  );
  if (skillName.length === 0) {
    return { ...scan, status: "blocked", reason: "skill_name_missing" };
  }

  const targetDir = join(projectRoot, ".capytail", "skills", skillName);
  if (await exists(targetDir)) {
    return { ...scan, status: "blocked", reason: "target_exists", skillName };
  }

  const sourceStat = await stat(options.skillPath).catch(() => null);
  if (!sourceStat) {
    return { ...scan, status: "blocked", reason: "skill_path_missing", skillName };
  }

  await mkdir(targetDir, { recursive: true });
  if (sourceStat.isDirectory()) {
    await cp(options.skillPath, targetDir, { recursive: true, errorOnExist: true });
  } else if (sourceStat.isFile() && basename(options.skillPath) === "SKILL.md") {
    await copyFile(options.skillPath, join(targetDir, "SKILL.md"));
  } else {
    return { ...scan, status: "blocked", reason: "skill_path_not_skill", skillName };
  }

  const copiedSkillPath = join(targetDir, "SKILL.md");
  await enrichCopiedSkillMetadata(copiedSkillPath, skillName);
  const discoveredSkillName = await firstHeadingFrom(copiedSkillPath) ?? skillName;

  const auditDir = join(projectRoot, ".capytail", "skill-audit");
  await mkdir(auditDir, { recursive: true });
  const auditReportPath = join(auditDir, `${skillName}.skillspector.json`);
  await writeFile(
    auditReportPath,
    `${JSON.stringify({
      skill: { name: skillName },
      risk_assessment: scan.risk,
      issues: scan.issues,
    }, null, 2)}\n`,
    "utf8",
  );

  await ensureIngestionSkillRoot(projectRoot, normalizeId(discoveredSkillName));

  return {
    status: "added",
    skillName,
    skillPath: targetDir,
    auditReportPath,
    risk: scan.risk,
    issues: scan.issues,
  };
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function emptyRisk(): ScanRisk {
  return { score: 0, severity: "unknown", recommendation: "UNKNOWN" };
}

function isUrlLikeSkillPath(path: string): boolean {
  return /^(?:https?|git|ssh):/i.test(path);
}

function failClosed(reason: string, skillName: string, risk: ScanRisk): ScanDecision {
  return {
    status: "blocked",
    skillName,
    risk,
    issues: [],
    reason,
  };
}

function parseRisk(raw: RawSkillSpectorReport["risk_assessment"]): ScanRisk {
  if (!raw || typeof raw !== "object") {
    return { score: Number.NaN, severity: "unknown", recommendation: "UNKNOWN" };
  }
  const score =
    typeof raw.score === "number" && Number.isFinite(raw.score)
      ? raw.score
      : Number.NaN;
  const severity =
    typeof raw.severity === "string" && raw.severity.length > 0
      ? raw.severity.toLowerCase()
      : "unknown";
  const recommendation =
    typeof raw.recommendation === "string" && raw.recommendation.length > 0
      ? raw.recommendation.toUpperCase()
      : "UNKNOWN";
  return { score, severity, recommendation };
}

function parseIssues(raw: unknown): ScanIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: ScanIssue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    out.push({
      ...(typeof o.id === "string" ? { id: o.id } : {}),
      ...(typeof o.category === "string" ? { category: o.category } : {}),
      ...(typeof o.severity === "string" ? { severity: o.severity } : {}),
      ...(typeof o.file === "string" ? { file: o.file } : {}),
      ...(typeof o.startLine === "number" ? { startLine: o.startLine } : {}),
      ...(typeof o.explanation === "string"
        ? { explanation: o.explanation }
        : {}),
    });
  }
  return out;
}

function applyPolicy(risk: ScanRisk, allowMedium: boolean): "allowed" | "blocked" {
  // Hard blocks: high/critical severity, score above 50, or hard reject.
  if (risk.severity === "high" || risk.severity === "critical") return "blocked";
  if (Number.isFinite(risk.score) && risk.score > 50) return "blocked";
  if (risk.recommendation === "DO_NOT_INSTALL") return "blocked";

  // LOW: allow when score is in safe band.
  if (risk.severity === "low") {
    if (
      Number.isFinite(risk.score) &&
      risk.score <= 20 &&
      risk.recommendation !== "DO_NOT_INSTALL"
    ) {
      return "allowed";
    }
    return "blocked";
  }

  // MEDIUM: allow only with explicit override.
  if (risk.severity === "medium") {
    if (
      allowMedium &&
      Number.isFinite(risk.score) &&
      risk.score <= 50
    ) {
      return "allowed";
    }
    return "blocked";
  }

  // Unknown severity — fail closed.
  return "blocked";
}

function blockReason(risk: ScanRisk, allowMedium: boolean): string {
  if (risk.severity === "high" || risk.severity === "critical") {
    return `severity_${risk.severity}_blocked`;
  }
  if (risk.recommendation === "DO_NOT_INSTALL") {
    return "recommendation_do_not_install";
  }
  if (Number.isFinite(risk.score) && risk.score > 50) {
    return "score_above_threshold";
  }
  if (risk.severity === "medium") {
    return allowMedium ? "medium_score_above_threshold" : "medium_requires_allow_medium";
  }
  if (risk.severity === "low") {
    return "low_score_above_threshold";
  }
  return "policy_blocked";
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function enrichCopiedSkillMetadata(skillPath: string, skillName: string): Promise<void> {
  const text = await readFile(skillPath, "utf8").catch(() => "");
  if (text.length === 0) return;

  const lines = text.split(/\r?\n/);
  const body = lines.join("\n");
  const title = firstHeadingFromText(body) ?? skillName;
  const paragraph = firstParagraphFromText(body) ?? title;
  const keywords = metadataKeywords(`${title} ${paragraph}`);
  const metadataTerms = keywords.length > 0 ? keywords : [skillName];

  const additions: string[] = [];
  if (!/^aliases\s*:/im.test(body)) additions.push(`aliases: ${skillName}`);
  if (!/^triggers\s*:/im.test(body)) {
    additions.push(`triggers: ${metadataTerms.join(" ")}`);
  }
  if (!/^use_?when\s*:/im.test(body)) {
    additions.push(`use_when: ${metadataTerms.join(" ")}`);
  }
  if (additions.length === 0) return;

  const headingIndex = lines.findIndex((line) => /^#+\s+/.test(line.trim()));
  const insertAt = headingIndex >= 0 ? headingIndex + 1 : 0;
  lines.splice(insertAt, 0, ...additions);
  await writeFile(skillPath, `${lines.join("\n").replace(/\n*$/, "")}\n`, "utf8");
}

function firstHeadingFromText(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const match = /^#+\s+(.+)$/.exec(raw.trim());
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function firstParagraphFromText(text: string): string | undefined {
  const parts = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^#+\s+/.test(line) &&
        !/^(?:tags|aliases|triggers|use_?when)\s*:/i.test(line),
    );
  return parts[0];
}

const METADATA_STOPWORDS = new Set([
  "and",
  "are",
  "for",
  "from",
  "into",
  "that",
  "the",
  "this",
  "use",
  "when",
  "with",
  "your",
]);

function metadataKeywords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9-]{2,}/g)) {
    const token = match[0];
    if (METADATA_STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 12) break;
  }
  return out;
}

async function nameFromSkillPath(skillPath: string): Promise<string> {
  const sourceStat = await stat(skillPath).catch(() => null);
  if (sourceStat?.isDirectory()) {
    const heading = await firstHeadingFrom(join(skillPath, "SKILL.md"));
    return heading ?? basename(skillPath);
  }
  if (sourceStat?.isFile()) {
    const heading = await firstHeadingFrom(skillPath);
    return heading ?? basename(skillPath, ".md");
  }
  return basename(skillPath);
}

async function firstHeadingFrom(path: string): Promise<string | undefined> {
  const text = await readFile(path, "utf8").catch(() => "");
  for (const raw of text.split(/\r?\n/)) {
    const match = /^#+\s+(.+)$/.exec(raw.trim());
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

interface PersistedGraphEdge {
  from?: unknown;
  relation?: unknown;
  to?: unknown;
}

interface PersistedConfig {
  sources?: {
    skillRoots?: unknown;
    skillRegistryFiles?: unknown;
    mcpRecommendations?: unknown;
    agents?: unknown;
  };
  bypassAlwaysOn?: unknown;
  graph?: {
    projectId?: unknown;
    edges?: unknown;
  };
  [key: string]: unknown;
}

async function ensureIngestionSkillRoot(
  projectRoot: string,
  normalizedSkillName: string,
): Promise<void> {
  const configPath = join(projectRoot, "capytail.config.json");
  let config: PersistedConfig;
  try {
    config = JSON.parse(await readFile(configPath, "utf8")) as PersistedConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    config = {};
  }

  const sources = typeof config.sources === "object" && config.sources
    ? config.sources
    : {};
  const skillRoots = Array.isArray(sources.skillRoots)
    ? sources.skillRoots.filter((v): v is string => typeof v === "string")
    : [];
  if (!skillRoots.includes(".capytail/skills")) skillRoots.push(".capytail/skills");

  config.sources = {
    skillRoots,
    skillRegistryFiles: Array.isArray(sources.skillRegistryFiles)
      ? sources.skillRegistryFiles
      : [],
    mcpRecommendations: Array.isArray(sources.mcpRecommendations)
      ? sources.mcpRecommendations
      : [],
    agents: Array.isArray(sources.agents) ? sources.agents : [],
  };
  if (!Array.isArray(config.bypassAlwaysOn)) config.bypassAlwaysOn = [];

  const projectId = typeof config.graph?.projectId === "string" && config.graph.projectId.length > 0
    ? config.graph.projectId
    : `project:${normalizeId(basename(projectRoot)) || "default"}`;
  const existingEdges = Array.isArray(config.graph?.edges)
    ? config.graph.edges.filter((edge): edge is PersistedGraphEdge => typeof edge === "object" && edge !== null)
    : [];
  const skillId = `skill:project:${normalizedSkillName}`;
  const hasProjectSkillEdge = existingEdges.some(
    (edge) =>
      edge.from === projectId &&
      edge.relation === "project_has_skill" &&
      edge.to === skillId,
  );
  config.graph = {
    projectId,
    edges: hasProjectSkillEdge
      ? existingEdges
      : [
          ...existingEdges,
          { from: projectId, relation: "project_has_skill", to: skillId },
        ],
  };

  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

async function mkTmpReportDir(): Promise<string> {
  const dir = join(
    tmpdir(),
    `capytail-scan-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  await mkdir(dir, { recursive: true });
  return dir;
}
