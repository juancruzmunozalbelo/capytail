// Capytail v0 router surface.
// Phase 1: listCapabilities with deterministic sort and optional filters.
// Phase 2: routeCapabilities with deterministic keyword scoring.
// Phase 3: optional cache refresh writes only .capytail/index.json.

import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import { loadConfig } from "./config.js";
import { discoverCapabilities, summarize } from "./discovery.js";
import { resolveGraph } from "./graph.js";
import { assertAllowedWrite } from "./safety.js";
import type {
  Capability,
  CapabilityKind,
  CapabilitySummary,
  DiscoverySummary,
  GraphEdge,
  GraphMetadata,
  GraphRelation,
  RouteSelection,
  RoutingStatus,
  SourceScope,
} from "./types.js";

export interface ListCapabilitiesOptions {
  projectRoot: string;
  kinds?: CapabilityKind[];
  status?: RoutingStatus[];
  refresh?: boolean;
}

export interface ListCapabilitiesResult {
  capabilities: CapabilitySummary[];
  discovery: DiscoverySummary;
}

export interface RouteCapabilitiesOptions {
  projectRoot: string;
  request: string;
  maxResults?: number;
  kinds?: CapabilityKind[];
}

export interface RouteCapabilitiesResult {
  query: string;
  selected: RouteSelection[];
  bypassedAlwaysOn: CapabilitySummary[];
  noMatchReason?: string;
  discovery: DiscoverySummary;
}

export interface GetCapabilityOptions {
  projectRoot: string;
  id: string;
}

export interface GetCapabilityResult {
  id: string;
  kind: "skill" | "agent";
  name: string;
  content: string;
}

export type CapabilityResolutionErrorCode =
  | "invalid-capability-reference"
  | "undiscovered-capability"
  | "unsupported-capability-kind"
  | "capability-unavailable";

export class CapabilityResolutionError extends Error {
  readonly code: CapabilityResolutionErrorCode;
  readonly id: string;

  constructor(code: CapabilityResolutionErrorCode, id: string, message: string) {
    super(message);
    this.name = "CapabilityResolutionError";
    this.code = code;
    this.id = id;
  }
}

const KIND_SET = new Set<CapabilityKind>([
  "skill",
  "mcp_server",
  "mcp_tool",
  "agent",
]);

const STATUS_SET = new Set<RoutingStatus>([
  "routable",
  "recommended_only",
  "unavailable",
  "bypassed_always_on",
]);

const SCOPE_ORDER: Record<SourceScope, number> = {
  project: 0,
  configured: 1,
  user: 2,
  global: 3,
};

const KIND_ORDER: Record<CapabilityKind, number> = {
  agent: 0,
  skill: 1,
  mcp_server: 2,
  mcp_tool: 3,
};

// ponytail: short built-in stopword list. Add domain stopwords when needed.
const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "will",
  "with",
]);

const MIN_SCORE = 3;
const DEFAULT_MAX_RESULTS = 5;
const ABSOLUTE_MAX_RESULTS = 10;

// ponytail: weights match design.md exactly; centralize constants here.
const WEIGHT_PHRASE = 8;
const WEIGHT_TRIGGER = 6;
const WEIGHT_TAG = 5;
const WEIGHT_NAME_TOKEN = 4;
const WEIGHT_DESC_TOKEN = 2;
const WEIGHT_PATH_TOKEN = 1;
const WEIGHT_SCOPE_BOOST = 1;
const WEIGHT_GENERIC_PENALTY = -3;

// ponytail: fixed graph boosts per design.md. Phase 3 (overrides) extends this;
// Phase 2 only adds depth-1 boosts that don't reorder eligibility.
const GRAPH_BOOST: Record<string, number> = {
  project_has_skill: 10,
  project_has_agent: 10,
  project_has_mcp_server: 8,
  project_has_mcp_tool: 8,
  skill_uses_mcp_tool: 6,
  agent_prefers_skill: 6,
  mcp_tool_belongs_to_server: 2,
};
const GRAPH_OVERRIDE_PROJECT_BOOST = 20;
const GRAPH_OVERRIDE_TARGET_PENALTY = 5;

function applyFilters(
  caps: Capability[],
  options: ListCapabilitiesOptions,
): Capability[] {
  const wantedKinds =
    options.kinds && options.kinds.length > 0
      ? new Set(options.kinds.filter((k) => KIND_SET.has(k)))
      : null;
  const wantedStatus =
    options.status && options.status.length > 0
      ? new Set(options.status.filter((s) => STATUS_SET.has(s)))
      : null;
  return caps.filter((c) => {
    if (wantedKinds && !wantedKinds.has(c.kind)) return false;
    if (wantedStatus && !wantedStatus.has(c.status)) return false;
    return true;
  });
}

export async function getCapabilityContent(
  options: GetCapabilityOptions,
): Promise<GetCapabilityResult> {
  validateCapabilityId(options.id);

  const { config } = await loadConfig(options.projectRoot);
  const result = await discoverCapabilities(options.projectRoot, config);
  const capability = result.capabilities.find((c) => c.id === options.id);

  if (!capability) {
    throw new CapabilityResolutionError(
      "undiscovered-capability",
      options.id,
      `Capability not discovered: ${options.id}`,
    );
  }
  if (capability.kind !== "skill" && capability.kind !== "agent") {
    throw new CapabilityResolutionError(
      "unsupported-capability-kind",
      options.id,
      `Capability kind is not retrievable: ${capability.kind}`,
    );
  }
  if (capability.status !== "routable") {
    throw unavailable(options.id);
  }
  if (!capability.contentRef) {
    throw unavailable(options.id);
  }
  if (capability.kind === "skill" && basename(capability.contentRef) !== "SKILL.md") {
    throw unavailable(options.id);
  }
  if (capability.kind === "agent" && capability.contentRef.startsWith("agent:")) {
    throw unavailable(options.id);
  }

  try {
    if (!(await isInsideProject(options.projectRoot, capability.contentRef))) {
      throw unavailable(options.id);
    }
    const content = await readFile(capability.contentRef, "utf8");
    return {
      id: capability.id,
      kind: capability.kind,
      name: capability.name,
      content,
    };
  } catch {
    throw unavailable(options.id);
  }
}

async function isInsideProject(projectRoot: string, target: string): Promise<boolean> {
  const root = await realpath(projectRoot);
  const resolved = await realpath(target);
  const rel = relative(root, resolved);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function validateCapabilityId(id: string): void {
  if (!/^(?:skill|agent|mcp_server|mcp_tool):(?:project|configured|user|global):[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new CapabilityResolutionError(
      "invalid-capability-reference",
      id,
      "Capability reference must be a logical discovered capability ID.",
    );
  }
}

function unavailable(id: string): CapabilityResolutionError {
  return new CapabilityResolutionError(
    "capability-unavailable",
    id,
    `Capability is not retrievable: ${id}`,
  );
}

/**
 * List discovered capabilities for a project root.
 * Pure read unless `refresh` is true. Refresh writes only the router-owned
 * `.capytail/index.tmp` then renames it to `.capytail/index.json`.
 */
export async function listCapabilities(
  options: ListCapabilitiesOptions,
): Promise<ListCapabilitiesResult> {
  const { config } = await loadConfig(options.projectRoot);
  const result = await discoverCapabilities(options.projectRoot, config);
  const filtered = applyFilters(result.capabilities, options);
  const summaries = filtered.map(summarize);

  // Resolve graph edges against discovered capability IDs. Only attach
  // compact per-capability metadata + warnings; no full graph dump.
  const resolved = config.graph
    ? resolveGraph({
        config,
        capabilities: summaries,
        projectRoot: options.projectRoot,
      })
    : null;

  const capabilities: CapabilitySummary[] = resolved
    ? summaries.map((c) => attachGraphMeta(c, resolved.metadataByCapabilityId.get(c.id)))
    : summaries;

  const discovery: DiscoverySummary = {
    ...result.discovery,
    ...(resolved && resolved.warnings.length > 0
      ? { graphWarnings: resolved.warnings }
      : {}),
  };

  const output = { capabilities, discovery };

  if (options.refresh) {
    const indexPath = join(options.projectRoot, ".capytail", "index.json");
    const tmpPath = join(options.projectRoot, ".capytail", "index.tmp");
    assertAllowedWrite(indexPath, config.writableRoots, options.projectRoot);
    assertAllowedWrite(tmpPath, config.writableRoots, options.projectRoot);
    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(tmpPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
    await rename(tmpPath, indexPath);
  }

  return output;
}

function attachGraphMeta(
  summary: CapabilitySummary,
  meta: GraphMetadata | undefined,
): CapabilitySummary {
  if (!meta || isEmptyMeta(meta)) return summary;
  return { ...summary, graph: meta };
}

function isEmptyMeta(meta: GraphMetadata): boolean {
  return (
    (meta.relationCount ?? 0) === 0 &&
    (meta.relatedIds?.length ?? 0) === 0 &&
    (meta.overrides?.length ?? 0) === 0 &&
    (meta.overriddenBy?.length ?? 0) === 0 &&
    meta.bypassedByGraph !== true
  );
}

// ---------------------------------------------------------------------------
// Phase 2 — Deterministic routing
// ---------------------------------------------------------------------------

function tokenize(input: string): string[] {
  const matches = input.toLowerCase().match(/[a-z0-9][a-z0-9_-]+/g);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of matches) {
    if (STOPWORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

interface ScoredCapability {
  capability: Capability;
  score: number;
  matched: string[];
}

function containsPhrase(haystack: string, phrase: string): boolean {
  return haystack.toLowerCase().includes(phrase.toLowerCase());
}

function scoreCapability(
  capability: Capability,
  query: string,
  queryTokens: string[],
  nameTokens: Set<string>,
  descTokens: Set<string>,
  pathTokens: Set<string>,
  tagSet: Set<string>,
  triggerTokens: Set<string>,
  useWhenTokens: Set<string>,
): ScoredCapability | null {
  let score = 0;
  const matched = new Set<string>();

  // Exact phrase: id, normalized id, name, alias.
  const idPhrase = capability.id.split(":").pop() ?? "";
  if (idPhrase && query.length > 0 && containsPhrase(idPhrase, query)) {
    score += WEIGHT_PHRASE;
    matched.add(`id:${idPhrase}`);
  }
  if (query.length > 0 && containsPhrase(capability.name, query)) {
    score += WEIGHT_PHRASE;
    matched.add(`name:${capability.name.toLowerCase()}`);
  }
  for (const alias of capability.aliases) {
    if (query.length > 0 && containsPhrase(alias, query)) {
      score += WEIGHT_PHRASE;
      matched.add(`alias:${alias.toLowerCase()}`);
      break;
    }
  }

  for (const phrase of [...(capability.triggers ?? []), ...(capability.useWhen ?? [])]) {
    if (query.length > 0 && containsPhrase(phrase, query)) {
      score += WEIGHT_PHRASE;
      matched.add(`trigger:${phrase.toLowerCase()}`);
      break;
    }
  }

  for (const tok of queryTokens) {
    if (triggerTokens.has(tok) || useWhenTokens.has(tok)) {
      score += WEIGHT_TRIGGER;
      matched.add(`trigger:${tok}`);
    }
  }

  // Tag match (case-insensitive) — token of request found in tag set.
  for (const tok of queryTokens) {
    if (tagSet.has(tok)) {
      score += WEIGHT_TAG;
      matched.add(`tag:${tok}`);
    }
  }

  // Name token match.
  for (const tok of queryTokens) {
    if (nameTokens.has(tok)) {
      score += WEIGHT_NAME_TOKEN;
      matched.add(`name:${tok}`);
    }
    if (descTokens.has(tok)) {
      score += WEIGHT_DESC_TOKEN;
      matched.add(`description:${tok}`);
    }
    if (pathTokens.has(tok)) {
      score += WEIGHT_PATH_TOKEN;
      matched.add(`path:${tok}`);
    }
  }

  // Project scope tie boost.
  if (capability.source.scope === "project") {
    score += WEIGHT_SCOPE_BOOST;
  }

  if (isGenericSkill(capability)) {
    score += WEIGHT_GENERIC_PENALTY;
    matched.add("generic-penalty");
  }

  if (score < MIN_SCORE) return null;
  return { capability, score, matched: [...matched] };
}

function buildCapabilityIndex(cap: Capability): {
  nameTokens: Set<string>;
  descTokens: Set<string>;
  pathTokens: Set<string>;
  tagSet: Set<string>;
  triggerTokens: Set<string>;
  useWhenTokens: Set<string>;
} {
  return {
    nameTokens: new Set(tokenize(cap.name)),
    descTokens: new Set(tokenize(cap.description ?? "")),
    pathTokens: new Set(tokenize(cap.source.path ?? "")),
    tagSet: new Set(cap.tags.map((t) => t.toLowerCase())),
    triggerTokens: new Set((cap.triggers ?? []).flatMap(tokenize)),
    useWhenTokens: new Set((cap.useWhen ?? []).flatMap(tokenize)),
  };
}

function compareScored(a: ScoredCapability, b: ScoredCapability): number {
  if (a.score !== b.score) return b.score - a.score;
  const scopeDiff =
    SCOPE_ORDER[a.capability.source.scope] -
    SCOPE_ORDER[b.capability.source.scope];
  if (scopeDiff !== 0) return scopeDiff;
  const kindDiff = KIND_ORDER[a.capability.kind] - KIND_ORDER[b.capability.kind];
  if (kindDiff !== 0) return kindDiff;
  const nameDiff = a.capability.name.localeCompare(b.capability.name);
  if (nameDiff !== 0) return nameDiff;
  return a.capability.id.localeCompare(b.capability.id);
}

function buildReason(matched: string[]): string {
  // ponytail: deterministic reason phrase, sorted matched list for stability.
  const sorted = [...matched].sort();
  return `matched ${sorted.join(" and ")}`;
}

// ponytail: graph-boost helper. Mutates the scored candidate in place by
// appending matched-graph-relation entries and adding fixed boosts. Boosts
// only fire for eligible candidates — the caller has already passed
// MIN_SCORE before reaching here. `eligibleIds` gates source-side boosts so
// skill_uses_mcp_tool / agent_prefers_skill / mcp_tool_belongs_to_server
// only fire when the other endpoint is also eligible.
function applyGraphBoosts(
  scored: ScoredCapability,
  ctx: {
    outgoing: Map<string, GraphEdge[]>;
    incoming: Map<string, GraphEdge[]>;
    projectId: string | null;
    eligibleIds: Set<string>;
  },
): void {
  const { outgoing, incoming, projectId, eligibleIds } = ctx;
  const cap = scored.capability;
  const matched = new Set<string>(scored.matched);

  const addBoost = (relation: GraphRelation): void => {
    const boost = GRAPH_BOOST[relation];
    if (typeof boost !== "number") return;
    scored.score += boost;
    matched.add(`graph:${relation}`);
  };
  const addOverrideBoost = (): void => {
    scored.score += GRAPH_OVERRIDE_PROJECT_BOOST;
    matched.add("graph:project_overrides_global");
  };
  const addOverridePenalty = (): void => {
    scored.score -= GRAPH_OVERRIDE_TARGET_PENALTY;
    matched.add("graph:project_overrides_global");
  };

  // Outgoing edges from this candidate.
  for (const edge of outgoing.get(cap.id) ?? []) {
    if (edge.relation === "project_overrides_global") {
      if (eligibleIds.has(edge.to)) addOverrideBoost();
      continue;
    }
    // source-side checks require the source to also be eligible.
    if (edge.relation === "skill_uses_mcp_tool" && edge.from === cap.id) {
      if (eligibleIds.has(edge.to)) addBoost(edge.relation);
      continue;
    }
    if (
      edge.relation === "mcp_tool_belongs_to_server" &&
      edge.from === cap.id
    ) {
      if (eligibleIds.has(edge.to)) addBoost(edge.relation);
      continue;
    }
    // project_has_* only when the project node is the source.
    if (
      projectId &&
      edge.from === projectId &&
      (edge.relation === "project_has_skill" ||
        edge.relation === "project_has_agent" ||
        edge.relation === "project_has_mcp_server" ||
        edge.relation === "project_has_mcp_tool")
    ) {
      addBoost(edge.relation);
      continue;
    }
  }

  // Incoming edges to this candidate.
  for (const edge of incoming.get(cap.id) ?? []) {
    if (edge.relation === "project_overrides_global") {
      if (eligibleIds.has(edge.from)) addOverridePenalty();
      continue;
    }
    if (
      edge.relation === "project_has_skill" ||
      edge.relation === "project_has_agent" ||
      edge.relation === "project_has_mcp_server" ||
      edge.relation === "project_has_mcp_tool"
    ) {
      addBoost(edge.relation);
      continue;
    }
    if (edge.relation === "skill_uses_mcp_tool") {
      // tool side: source skill must also be eligible.
      if (eligibleIds.has(edge.from)) addBoost(edge.relation);
      continue;
    }
    if (edge.relation === "agent_prefers_skill") {
      // skill side: preferring agent must also be eligible.
      if (eligibleIds.has(edge.from)) addBoost(edge.relation);
      continue;
    }
    if (edge.relation === "mcp_tool_belongs_to_server") {
      // server side: tool must also be eligible.
      if (eligibleIds.has(edge.from)) addBoost(edge.relation);
      continue;
    }
  }

  scored.matched = [...matched];
}

/**
 * Deterministic capability routing.
 *
 * Scoring (matches design.md weights):
 *   exact id/name/alias phrase: +8
 *   tag match:                  +5
 *   name token match:           +4
 *   description token match:    +2
 *   source path token match:    +1
 *   project scope tie boost:    +1
 *   minimum score:              3
 *
 * Returns compact summaries only — full bodies and MCP schemas are excluded
 * by Phase 1's `summarize` step.
 */
export async function routeCapabilities(
  options: RouteCapabilitiesOptions,
): Promise<RouteCapabilitiesResult> {
  const query = options.request;
  const queryTokens = tokenize(query);
  const wantedKinds =
    options.kinds && options.kinds.length > 0
      ? new Set(options.kinds.filter((k) => KIND_SET.has(k)))
      : null;

  const maxResults = Math.max(
    1,
    Math.min(
      options.maxResults ?? DEFAULT_MAX_RESULTS,
      ABSOLUTE_MAX_RESULTS,
    ),
  );

  const { config } = await loadConfig(options.projectRoot);
  const result = await discoverCapabilities(options.projectRoot, config);

  // Resolve graph edges (depth-1) against discovered capability IDs so we can
  // apply fixed boosts to candidates that already passed baseline eligibility.
  const summariesForGraph = result.capabilities.map(summarize);
  const resolved = config.graph
    ? resolveGraph({
        config,
        capabilities: summariesForGraph,
        projectRoot: options.projectRoot,
      })
    : null;
  // ponytail: build id -> outgoing edges and id -> incoming edges for O(1)
  // lookup during scoring. Boost reasons append `graph:<relation>` for
  // explainability.
  const outgoingByFrom = resolved ? resolved.outgoingByFrom : new Map<string, GraphEdge[]>();
  const incomingByTo = resolved ? resolved.incomingByTo : new Map<string, GraphEdge[]>();
  const projectId = resolved ? resolved.projectId : null;

  const bypassed: CapabilitySummary[] = [];
  const scoredAll: ScoredCapability[] = [];
  for (const cap of result.capabilities) {
    if (cap.status === "bypassed_always_on") {
      bypassed.push(summarize(cap));
      continue;
    }
    if (cap.status === "unavailable") continue;
    if (wantedKinds && !wantedKinds.has(cap.kind)) continue;

    const idx = buildCapabilityIndex(cap);
    const scored = scoreCapability(
      cap,
      query,
      queryTokens,
      idx.nameTokens,
      idx.descTokens,
      idx.pathTokens,
      idx.tagSet,
      idx.triggerTokens,
      idx.useWhenTokens,
    );
    // Baseline threshold already applied inside scoreCapability. Push all
    // eligible candidates first so dependent boosts (skill_uses_mcp_tool,
    // agent_prefers_skill, mcp_tool_belongs_to_server) can check source
    // eligibility by id without rescanning.
    if (scored) scoredAll.push(scored);
  }

  // Compute the eligible set: ids that passed baseline scoring. Boosts that
  // depend on a source-side capability (skill_uses_mcp_tool,
  // agent_prefers_skill, mcp_tool_belongs_to_server) only fire when the
  // source id is in this set.
  const eligibleIds = new Set<string>(scoredAll.map((s) => s.capability.id));

  for (const scored of scoredAll) {
    applyGraphBoosts(scored, {
      outgoing: outgoingByFrom,
      incoming: incomingByTo,
      projectId,
      eligibleIds,
    });
  }

  scoredAll.sort(compareScored);

  const top = scoredAll.slice(0, maxResults);
  const selected: RouteSelection[] = top.map((s) => ({
    ...summarize(s.capability),
    score: s.score,
    matched: s.matched,
    reason: buildReason(s.matched),
  }));

  const out: RouteCapabilitiesResult = {
    query,
    selected,
    bypassedAlwaysOn: bypassed,
    discovery: result.discovery,
  };
  if (selected.length === 0) {
    out.noMatchReason =
      "no capability reached the minimum score of 3 for this request";
  }
  return out;
}

const GENERIC_SKILL_NAMES = new Set([
  "activation contract",
  "overview",
  "introduction",
  "when to use",
]);

function isGenericSkill(capability: Capability): boolean {
  return capability.kind === "skill" && GENERIC_SKILL_NAMES.has(capability.name.toLowerCase());
}

export const __testing = { applyFilters, isGenericSkill };
