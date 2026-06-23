// Capytail v0 capability-graph resolver.
// Phase 1: depth-1 resolution against discovered capability IDs, compact
// per-capability metadata, and unresolved-reference warnings. No traversal,
// no scoring, no full graph dump.

import { basename } from "node:path";

import type { CapytailConfig, GraphConfig } from "./config.js";
import type {
  CapabilitySummary,
  GraphEdge,
  GraphMetadata,
  GraphWarning,
} from "./types.js";

export interface ResolveGraphOptions {
  config: CapytailConfig;
  capabilities: CapabilitySummary[];
  /** Optional explicit override; defaults to `graph.projectId`, then `project:<basename>`. */
  projectId?: string;
  /** Optional project root; only used as a fallback when no projectId is available. */
  projectRoot?: string;
}

export interface ResolveGraphResult {
  edges: GraphEdge[];
  warnings: GraphWarning[];
  outgoingByFrom: Map<string, GraphEdge[]>;
  incomingByTo: Map<string, GraphEdge[]>;
  metadataByCapabilityId: Map<string, GraphMetadata>;
  projectId: string;
}

/** ponytail: one source of truth — basename of a path is rare but valid. */
function defaultProjectIdFor(projectRoot: string | undefined): string {
  if (!projectRoot) return "project:unknown";
  return `project:${basename(projectRoot)}`;
}

/** ponytail: trim a string array, drop empty strings, return undefined when empty. */
function compactIds(ids: Iterable<string>): string[] | undefined {
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (trimmed.length === 0) continue;
    out.push(trimmed);
  }
  return out.length > 0 ? out.sort() : undefined;
}

function ensureMeta(
  map: Map<string, GraphMetadata>,
  id: string,
): GraphMetadata {
  let m = map.get(id);
  if (!m) {
    m = {};
    map.set(id, m);
  }
  return m;
}

/**
 * Resolve a graph configuration against a discovered capability set.
 *
 * - `graph.projectId` is treated as a valid node even though it is not a
 *   capability (allows `from: "project:<id>"` edges).
 * - Both endpoints must be valid: either the configured projectId, or a
 *   discovered capability id.
 * - Edges with unknown endpoints are skipped with a `GraphWarning`.
 * - Resolved edges populate `outgoingByFrom` / `incomingByTo` indexes and a
 *   compact `metadataByCapabilityId` (relationCount, relatedIds, overrides,
 *   overriddenBy, bypassedByGraph). The graph is never returned as a dump.
 */
export function resolveGraph(options: ResolveGraphOptions): ResolveGraphResult {
  const { config, capabilities } = options;
  const graphConfig: GraphConfig | undefined = config.graph;
  const projectId =
    options.projectId ??
    graphConfig?.projectId ??
    defaultProjectIdFor(
      // ponytail: projectRoot is optional; we fall back to basename via the
      // caller when available. Tests can pass projectId directly.
      undefined,
    );

  const knownIds = new Set<string>(capabilities.map((c) => c.id));
  knownIds.add(projectId);

  const edges: GraphEdge[] = [];
  const warnings: GraphWarning[] = [];
  const outgoingByFrom = new Map<string, GraphEdge[]>();
  const incomingByTo = new Map<string, GraphEdge[]>();
  const metadataByCapabilityId = new Map<string, GraphMetadata>();

  const rawEdges = graphConfig?.edges ?? [];
  for (const edge of rawEdges) {
    const fromKnown = knownIds.has(edge.from);
    const toKnown = knownIds.has(edge.to);
    if (!fromKnown && !toKnown) {
      warnings.push({
        edge,
        reason: `unresolved reference: from "${edge.from}" and to "${edge.to}" are not discovered`,
      });
      continue;
    }
    if (!fromKnown) {
      warnings.push({
        edge,
        reason: `unresolved reference: from "${edge.from}" is not discovered`,
      });
      continue;
    }
    if (!toKnown) {
      warnings.push({
        edge,
        reason: `unresolved reference: to "${edge.to}" is not discovered`,
      });
      continue;
    }

    edges.push(edge);

    const out = outgoingByFrom.get(edge.from);
    if (out) out.push(edge);
    else outgoingByFrom.set(edge.from, [edge]);

    const inc = incomingByTo.get(edge.to);
    if (inc) inc.push(edge);
    else incomingByTo.set(edge.to, [edge]);

    // Compact per-capability metadata.
    if (knownIds.has(edge.from) && !outgoingByFrom.get(edge.from)?.length) {
      ensureMeta(metadataByCapabilityId, edge.from);
    }
    const fromMeta = ensureMeta(metadataByCapabilityId, edge.from);
    const toMeta = ensureMeta(metadataByCapabilityId, edge.to);

    const relatedForFrom = new Set<string>(fromMeta.relatedIds ?? []);
    if (edge.to !== edge.from && knownIds.has(edge.to) && edge.to !== projectId) {
      relatedForFrom.add(edge.to);
    }
    const fromRelated = compactIds(relatedForFrom);
    if (fromRelated) fromMeta.relatedIds = fromRelated;

    const relatedForTo = new Set<string>(toMeta.relatedIds ?? []);
    if (edge.from !== edge.to && knownIds.has(edge.from) && edge.from !== projectId) {
      relatedForTo.add(edge.from);
    }
    const toRelated = compactIds(relatedForTo);
    if (toRelated) toMeta.relatedIds = toRelated;

    // Special metadata for project_overrides_global / reducer bypass.
    if (edge.relation === "project_overrides_global") {
      const ov = new Set<string>(fromMeta.overrides ?? []);
      ov.add(edge.to);
      fromMeta.overrides = [...ov].sort();
      const ob = new Set<string>(toMeta.overriddenBy ?? []);
      ob.add(edge.from);
      toMeta.overriddenBy = [...ob].sort();
    }
    if (edge.relation === "reducer_bypassed_always_on") {
      // Mark both ends: reducer side has bypassedByGraph; the target is the
      // capability that is bypassed by a graph-asserted reducer.
      fromMeta.bypassedByGraph = true;
      toMeta.bypassedByGraph = true;
    }
  }

  // Fill in relationCount + sorted relatedIds for every metadata entry.
  for (const [id, meta] of metadataByCapabilityId) {
    const out = outgoingByFrom.get(id) ?? [];
    const inc = incomingByTo.get(id) ?? [];
    meta.relationCount = out.length + inc.length;
    if (meta.relatedIds) meta.relatedIds = [...meta.relatedIds].sort();
  }

  // Make sure all touched capability IDs end up in the metadata map (even if
  // their metadata ended up being the default empty {}). Caller may still
  // need them.
  for (const c of capabilities) ensureMeta(metadataByCapabilityId, c.id);

  return {
    edges,
    warnings,
    outgoingByFrom,
    incomingByTo,
    metadataByCapabilityId,
    projectId,
  };
}

export const __testing = {
  defaultProjectIdFor,
  compactIds,
};