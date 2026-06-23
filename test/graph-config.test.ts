// Capytail v0 capability-graph config parsing tests.
// Phase 0: Graph types and config parsing only. No resolver, no boosts yet.
// RED first: every test here must fail before GREEN implementation in
// src/config.ts and src/types.ts.

import test from "node:test";
import assert from "node:assert/strict";

import { __testing, loadConfig } from "../src/config.js";
import {
  GRAPH_RELATIONS,
  type GraphEdge,
  type GraphRelation,
} from "../src/types.js";

const VALID_RELATIONS: ReadonlyArray<GraphRelation> = [
  "project_has_skill",
  "project_has_agent",
  "project_has_mcp_server",
  "project_has_mcp_tool",
  "skill_uses_mcp_tool",
  "agent_prefers_skill",
  "mcp_tool_belongs_to_server",
  "reducer_bypassed_always_on",
  "project_overrides_global",
];

test("graph: parseConfig accepts valid graph.projectId and a list of valid graph.edges", () => {
  const raw = {
    sources: {
      skillRoots: ["skills"],
      skillRegistryFiles: [],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [],
    graph: {
      projectId: "project:capytail",
      edges: [
        {
          from: "project:capytail",
          relation: "project_has_skill",
          to: "skill:project:sdd-apply",
        },
        {
          from: "skill:project:code-review",
          relation: "skill_uses_mcp_tool",
          to: "mcp_tool:configured:github-pull_request_read",
        },
      ],
    },
  };

  const cfg = __testing.parseConfig(raw);

  assert.equal(
    cfg.graph?.projectId,
    "project:capytail",
    "graph.projectId must be preserved when present",
  );
  assert.ok(Array.isArray(cfg.graph?.edges));
  assert.equal(cfg.graph?.edges.length, 2);

  const e0 = cfg.graph?.edges[0] as GraphEdge;
  assert.deepEqual(e0, {
    from: "project:capytail",
    relation: "project_has_skill",
    to: "skill:project:sdd-apply",
  });
});

test("graph: parseConfig accepts every relation in the fixed relation set", () => {
  for (const relation of VALID_RELATIONS) {
    const cfg = __testing.parseConfig({
      sources: {
        skillRoots: [],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      graph: {
        edges: [{ from: "project:x", relation, to: "skill:x" }],
      },
    });
    assert.equal(cfg.graph?.edges.length, 1);
    assert.equal(cfg.graph?.edges[0]?.relation, relation);
  }
});

test("graph: GRAPH_RELATIONS export is exactly the fixed relation set (no user-defined weights)", () => {
  assert.ok(Array.isArray(GRAPH_RELATIONS));
  assert.equal(GRAPH_RELATIONS.length, VALID_RELATIONS.length);
  for (const r of VALID_RELATIONS) {
    assert.ok(
      GRAPH_RELATIONS.includes(r),
      `GRAPH_RELATIONS missing fixed relation ${r}`,
    );
  }
});

test("graph: malformed edges are dropped without throwing (missing field, wrong type, unknown relation)", () => {
  const raw = {
    sources: {
      skillRoots: [],
      skillRegistryFiles: [],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [],
    graph: {
      projectId: "project:capytail",
      edges: [
        // valid edge — should be kept
        { from: "project:capytail", relation: "project_has_skill", to: "skill:kept" },
        // missing 'to'
        { from: "project:capytail", relation: "project_has_skill" },
        // non-string 'from'
        { from: 42, relation: "project_has_skill", to: "skill:x" },
        // unknown relation
        { from: "project:capytail", relation: "made_up_relation", to: "skill:x" },
        // null entry
        null,
        // not an object
        "string-edge",
        // wrong relation type (number)
        { from: "project:capytail", relation: 7, to: "skill:x" },
      ],
    },
  };

  const cfg = __testing.parseConfig(raw);

  assert.equal(cfg.graph?.edges.length, 1);
  const kept = cfg.graph?.edges[0] as GraphEdge;
  assert.equal(kept.from, "project:capytail");
  assert.equal(kept.relation, "project_has_skill");
  assert.equal(kept.to, "skill:kept");
});

test("graph: user-defined relation weights/boosts are not accepted on edges", () => {
  const raw = {
    sources: {
      skillRoots: [],
      skillRegistryFiles: [],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [],
    graph: {
      edges: [
        {
          from: "project:capytail",
          relation: "project_has_skill",
          to: "skill:x",
          weight: 99,
          boost: 42,
          score: 7,
        },
      ],
    },
  };

  const cfg = __testing.parseConfig(raw);

  // Edge still parses (relation is valid), but no weight/boost/score field
  // is exposed on the parsed shape — first slice is fixed-relation only.
  const e = cfg.graph?.edges[0] as unknown as Record<string, unknown>;
  assert.equal(e.weight, undefined, "weight must not survive parsing");
  assert.equal(e.boost, undefined, "boost must not survive parsing");
  assert.equal(e.score, undefined, "score must not survive parsing");
  assert.deepEqual(Object.keys(e).sort(), ["from", "relation", "to"]);
});

test("graph: user-defined relation weights are not accepted at the graph level either", () => {
  const raw = {
    sources: {
      skillRoots: [],
      skillRegistryFiles: [],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [],
    graph: {
      projectId: "project:capytail",
      weights: { project_has_skill: 100 },
      boosts: { project_has_skill: 100 },
      edges: [
        { from: "project:capytail", relation: "project_has_skill", to: "skill:x" },
      ],
    },
  };

  const cfg = __testing.parseConfig(raw);

  const graphObj = cfg.graph as unknown as Record<string, unknown>;
  assert.equal(graphObj.weights, undefined, "graph.weights must be discarded");
  assert.equal(graphObj.boosts, undefined, "graph.boosts must be discarded");
  // Edge still parses; graph keeps only projectId + edges.
  assert.deepEqual(Object.keys(graphObj).sort(), ["edges", "projectId"]);
  assert.equal(cfg.graph?.edges.length, 1);
});

test("graph: loadConfig reads graph section from capytail.config.json on disk", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "capytail-graph-"));
  try {
    await writeFile(
      join(root, "capytail.config.json"),
      JSON.stringify({
        sources: {
          skillRoots: [],
          skillRegistryFiles: [],
          mcpRecommendations: [],
          agents: [],
        },
        bypassAlwaysOn: [],
        graph: {
          projectId: "project:demo",
          edges: [
            {
              from: "project:demo",
              relation: "project_has_agent",
              to: "agent:configured:sdd-design",
            },
          ],
        },
      }),
      "utf8",
    );

    const result = await loadConfig(root);
    assert.equal(result.loadedFrom, "capytail.config.json");
    assert.equal(result.config.graph?.projectId, "project:demo");
    assert.equal(result.config.graph?.edges.length, 1);
    assert.equal(
      result.config.graph?.edges[0]?.relation,
      "project_has_agent",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("graph: missing graph section is allowed and defaults to undefined", () => {
  const cfg = __testing.parseConfig({
    sources: {
      skillRoots: [],
      skillRegistryFiles: [],
      mcpRecommendations: [],
      agents: [],
    },
    bypassAlwaysOn: [],
  });
  assert.equal(cfg.graph, undefined, "graph must be absent when not configured");
});
