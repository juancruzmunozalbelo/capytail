// Capytail v0 config loader.
// JSON only. Search <projectRoot>/capytail.config.json, then
// <projectRoot>/.capytail/config.json, then built-in defaults.
// Missing configured paths are not fatal — callers receive discovery
// `skipped` entries from the discovery layer.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { GRAPH_RELATIONS, type GraphEdge, type GraphRelation } from "./types.js";

export interface McpRecommendationConfig {
  id: string;
  name: string;
  tools: string[];
  description?: string;
  tags?: string[];
}

export interface AgentConfig {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  path?: string;
}

export interface BypassConfig {
  id: string;
  name?: string;
  reason?: string;
}

export interface GraphConfig {
  projectId?: string;
  edges: GraphEdge[];
}

export interface CapytailConfig {
  sources: {
    skillRoots: string[];
    skillRegistryFiles: string[];
    mcpRecommendations: McpRecommendationConfig[];
    agents: AgentConfig[];
  };
  bypassAlwaysOn: BypassConfig[];
  writableRoots?: string[];
  graph?: GraphConfig;
}

export const DEFAULT_BYPASS_REDUCERS: BypassConfig[] = [
  { id: "lumen", reason: "context reducer" },
  { id: "headroom", reason: "context reducer" },
  { id: "context-mode", reason: "context reducer" },
];

const DEFAULT_CONFIG: CapytailConfig = {
  sources: {
    skillRoots: [".atl", ".pi/skills", "skills"],
    skillRegistryFiles: [".atl/skill-registry.md"],
    mcpRecommendations: [],
    agents: [],
  },
  bypassAlwaysOn: DEFAULT_BYPASS_REDUCERS,
};

/**
 * Config files searched in order. First existing JSON file wins.
 * Tests can override this list; production callers use the default.
 */
const DEFAULT_SEARCH_PATHS: ReadonlyArray<string> = [
  "capytail.config.json",
  ".capytail/config.json",
];

export interface LoadConfigOptions {
  /** Override the search order; useful for tests. */
  searchPaths?: ReadonlyArray<string>;
}

/**
 * Result of attempting to load config from disk.
 * `config` is always populated (defaults merged in); `loadedFrom` records
 * which file was used, or `null` when only defaults applied.
 */
export interface LoadConfigResult {
  config: CapytailConfig;
  loadedFrom: string | null;
  /** Parse/read failures per attempted path; not fatal. */
  errors: { path: string; reason: string }[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mergeBypass(
  base: BypassConfig[],
  override: BypassConfig[] | undefined,
): BypassConfig[] {
  if (!override || override.length === 0) return base;
  // Override appends; base defaults are preserved if user didn't specify them.
  // De-dupe by id, keeping override entries first.
  const seen = new Set<string>();
  const out: BypassConfig[] = [];
  for (const b of override) {
    if (typeof b.id !== "string" || seen.has(b.id)) continue;
    seen.add(b.id);
    out.push(b);
  }
  for (const b of base) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    out.push(b);
  }
  return out;
}

function parseConfig(raw: unknown): CapytailConfig {
  if (!isPlainObject(raw)) return DEFAULT_CONFIG;
  const sources = isPlainObject(raw.sources) ? raw.sources : {};
  const skillRoots = Array.isArray(sources.skillRoots)
    ? sources.skillRoots.filter((s): s is string => typeof s === "string")
    : DEFAULT_CONFIG.sources.skillRoots;
  const skillRegistryFiles = Array.isArray(sources.skillRegistryFiles)
    ? sources.skillRegistryFiles.filter(
        (s): s is string => typeof s === "string",
      )
    : DEFAULT_CONFIG.sources.skillRegistryFiles;
  const mcpRecommendations = Array.isArray(sources.mcpRecommendations)
    ? sources.mcpRecommendations.filter(isPlainObject).map((m) => ({
        id: typeof m.id === "string" ? m.id : "",
        name: typeof m.name === "string" ? m.name : "",
        tools: Array.isArray(m.tools)
          ? m.tools.filter((t): t is string => typeof t === "string")
          : [],
        description: typeof m.description === "string" ? m.description : "",
        tags: Array.isArray(m.tags)
          ? m.tags.filter((t): t is string => typeof t === "string")
          : [],
      }))
    : [];
  const agents = Array.isArray(sources.agents)
    ? sources.agents.filter(isPlainObject).map((a) => ({
        id: typeof a.id === "string" ? a.id : "",
        name: typeof a.name === "string" ? a.name : "",
        description: typeof a.description === "string" ? a.description : "",
        tags: Array.isArray(a.tags)
          ? a.tags.filter((t): t is string => typeof t === "string")
          : [],
        ...(typeof a.path === "string" && a.path.length > 0
          ? { path: a.path }
          : {}),
      }))
    : [];
  const bypass = Array.isArray(raw.bypassAlwaysOn)
    ? raw.bypassAlwaysOn.filter(isPlainObject).map((b) => ({
        id: typeof b.id === "string" ? b.id : "",
        name: typeof b.name === "string" ? b.name : "",
        reason: typeof b.reason === "string" ? b.reason : "",
      }))
    : undefined;
  const writableRoots = Array.isArray(raw.writableRoots)
    ? raw.writableRoots.filter((r): r is string => typeof r === "string")
    : undefined;

  const graph = parseGraph(raw.graph);

  return {
    sources: {
      skillRoots,
      skillRegistryFiles,
      mcpRecommendations,
      agents,
    },
    bypassAlwaysOn: mergeBypass(DEFAULT_CONFIG.bypassAlwaysOn, bypass),
    ...(writableRoots ? { writableRoots } : {}),
    ...(graph ? { graph } : {}),
  };
}

/**
 * Parse the optional `graph` section. Discards malformed edges and any
 * user-defined weight/boost fields — first slice uses the fixed relation set
 * from src/types.ts only.
 */
function parseGraph(raw: unknown): GraphConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const projectId =
    typeof raw.projectId === "string" ? raw.projectId : undefined;
  const edges: GraphEdge[] = [];
  if (Array.isArray(raw.edges)) {
    for (const e of raw.edges) {
      const parsed = parseGraphEdge(e);
      if (parsed) edges.push(parsed);
    }
  }
  // graph.weights / graph.boosts / per-edge weight/boost/score fields are
  // intentionally not accepted in the first slice.
  return { ...(projectId ? { projectId } : {}), edges };
}

function parseGraphEdge(raw: unknown): GraphEdge | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.from !== "string" || raw.from.length === 0) return null;
  if (typeof raw.to !== "string" || raw.to.length === 0) return null;
  if (typeof raw.relation !== "string") return null;
  const relation = raw.relation as GraphRelation;
  if (!(GRAPH_RELATIONS as ReadonlyArray<string>).includes(relation)) {
    return null;
  }
  // Only the three fixed fields survive. Anything else (weight, boost,
  // score, ...) is dropped without warning — first slice is fixed-relation.
  return { from: raw.from, relation, to: raw.to };
}

export async function loadConfig(
  projectRoot: string,
  options: LoadConfigOptions = {},
): Promise<LoadConfigResult> {
  const searchPaths = options.searchPaths ?? DEFAULT_SEARCH_PATHS;
  const errors: { path: string; reason: string }[] = [];

  for (const rel of searchPaths) {
    const abs = join(projectRoot, rel);
    try {
      const text = await readFile(abs, "utf8");
      const parsed: unknown = JSON.parse(text);
      return {
        config: parseConfig(parsed),
        loadedFrom: rel,
        errors,
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { cause?: unknown };
      if (e && typeof e === "object" && "code" in e && e.code === "ENOENT") {
        // Try next path silently — missing config is normal.
        continue;
      }
      errors.push({
        path: rel,
        reason: e instanceof Error ? e.message : String(err),
      });
    }
  }

  return { config: DEFAULT_CONFIG, loadedFrom: null, errors };
}

export const __testing = {
  DEFAULT_CONFIG,
  DEFAULT_SEARCH_PATHS,
  parseConfig,
};
