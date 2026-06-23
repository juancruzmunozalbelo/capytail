// Capytail v0 shared contracts.
// Mirrors the data model in openspec/changes/introduce-capability-router/design.md.
// Phase 0: declarations only. No behavior yet.

export type CapabilityKind = "skill" | "mcp_server" | "mcp_tool" | "agent";

export type SourceScope = "project" | "user" | "global" | "configured";

export type RoutingStatus =
  | "routable"
  | "recommended_only"
  | "unavailable"
  | "bypassed_always_on";

export interface CapabilitySource {
  scope: SourceScope;
  path?: string;
}

export interface Capability {
  /** Stable id: kind + source scope + normalized name. */
  id: string;
  kind: CapabilityKind;
  name: string;
  description?: string;
  tags: string[];
  aliases: string[];
  triggers?: string[];
  useWhen?: string[];
  status: RoutingStatus;
  source: CapabilitySource;
  /** MCP tool -> parent MCP server. */
  parentId?: string;
  /** Path or opaque ref; body not returned by default. */
  contentRef?: string;
}

export type CapabilitySummary = Omit<Capability, "contentRef"> & {
  /** ponytail: optional compact graph metadata attached by the router. */
  graph?: GraphMetadata;
};

export interface RouteSelection extends CapabilitySummary {
  score: number;
  reason: string;
  matched: string[];
}

export interface DiscoverySkippedEntry {
  path?: string;
  reason: string;
}

export interface DiscoverySummary {
  generatedAt: string;
  cacheUsed: boolean;
  sourceCount: number;
  capabilityCount: number;
  skipped: DiscoverySkippedEntry[];
  /** ponytail: only present when graph metadata is attached by the router. */
  graphWarnings?: GraphWarning[];
}

// ---------------------------------------------------------------------------
// Capability graph (Phase 0: types + config parsing only; no resolver yet).
// Fixed relation set — no user-defined weights in the first slice.
// ---------------------------------------------------------------------------

export const GRAPH_RELATIONS = [
  "project_has_skill",
  "project_has_agent",
  "project_has_mcp_server",
  "project_has_mcp_tool",
  "skill_uses_mcp_tool",
  "agent_prefers_skill",
  "mcp_tool_belongs_to_server",
  "reducer_bypassed_always_on",
  "project_overrides_global",
] as const;

export type GraphRelation = (typeof GRAPH_RELATIONS)[number];

export interface GraphEdge {
  from: string;
  relation: GraphRelation;
  to: string;
}

export interface GraphWarning {
  edge: GraphEdge;
  reason: string;
}

export interface GraphMetadata {
  relatedIds?: string[];
  relationCount?: number;
  overrides?: string[];
  overriddenBy?: string[];
  bypassedByGraph?: boolean;
}