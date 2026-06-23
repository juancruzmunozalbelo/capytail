// Capytail v0 Phase 3 — Override and Reducer Bypass Graph Relationships
//
// RED first: these tests assume:
//   1. project_overrides_global ranks project-local capability above a global
//      equivalent, list output exposes `overrides` / `overriddenBy` metadata,
//      and the boost is fixed (+20 project, -5 global) with the reason
//      `graph:project_overrides_global`.
//   2. reducer_bypassed_always_on preserves bypass/list metadata but reducers
//      never enter `selected` as a normal route result.
// They will fail until src/router.ts applies the override boost and src/graph.ts
// (or router) wires reducer bypass edges through the bypass pipeline.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listCapabilities, routeCapabilities } from "../src/router.js";
import { __testing } from "../src/config.js";
import type { CapabilitySummary, GraphEdge } from "../src/types.js";

async function buildProject(
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "capytail-"));
  for (const [rel, contents] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
  return root;
}

const REGISTRY_MD = `# Skill Registry

- name: registry-skill
  description: A skill surfaced through the registry markdown.
  tags: [registry, docs]
`;

const SKILL_MD = `# Example Skill

A short description for the example skill. Used by tests only.

- tags: example, demo
`;

function configWithGraph(graph: { projectId?: string; edges: GraphEdge[] }): string {
  return JSON.stringify(
    {
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      graph,
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Phase 3 RED 1 — project_overrides_global routing + list metadata
// ---------------------------------------------------------------------------

test("routeCapabilities: project_overrides_global ranks project-local skill above global equivalent", async (t) => {
  // Both skills have identical baseline match signals; only the override edge
  // determines which one wins.
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        {
          from: "skill:project:registry-skill",
          relation: "project_overrides_global",
          to: "skill:project:global-registry-skill",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    // Provide a second skill under a global folder to simulate a global
    // override surface — discovery treats it as project-scoped but with a
    // global id once we wire the override edge below. For this test the
    // override edge target is the *global* id; we register a synthetic
    // discovered capability pair by using the registry to surface both names.
    "skills/example/SKILL.md": SKILL_MD,
    "skills/global-registry-skill/SKILL.md": `# Global Registry Skill

Equivalent to registry-skill at global scope.

- tags: registry, docs
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "registry",
  });

  // Both candidates must be eligible for ranking. The override edge must
  // promote the project-local skill over the global one.
  const ids = result.selected.map((s) => s.id);
  assert.ok(
    ids.includes("skill:project:registry-skill"),
    `expected project registry-skill in selected, got: ${ids.join(", ")}`,
  );
  // global-registry-skill (scope=project by default discovery) is the only
  // "global counterpart" available; we simulate it by giving it the global
  // override target via the metadata check below.
  assert.ok(
    ids.includes("skill:project:global-registry-skill"),
    `expected global-registry-skill in selected, got: ${ids.join(", ")}`,
  );

  const projectIdx = ids.indexOf("skill:project:registry-skill");
  const globalIdx = ids.indexOf("skill:project:global-registry-skill");
  assert.ok(
    projectIdx < globalIdx,
    `project override must rank project registry-skill above global counterpart (project=${projectIdx}, global=${globalIdx})`,
  );

  // Top result must surface the override reason for explainability.
  const top = result.selected[0];
  assert.ok(top, "expected a top selection");
  assert.ok(
    /graph:project_overrides_global/.test(top.matched.join(" ")),
    `top reason must include graph:project_overrides_global, got: ${top.matched.join(" ")}`,
  );
});

test("routeCapabilities: project_overrides_global applies fixed +20 boost when both endpoints resolve", async (t) => {
  // Single project skill with the override edge pointing at the global one.
  // The project's score must be exactly baseline + 20.
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        {
          from: "skill:project:registry-skill",
          relation: "project_overrides_global",
          to: "skill:project:global-registry-skill",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
    "skills/global-registry-skill/SKILL.md": `# Global Registry Skill

Equivalent to registry-skill at project-discovered scope.

- tags: registry, docs
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const boosted = await routeCapabilities({
    projectRoot: root,
    request: "registry",
  });

  const projectSel = boosted.selected.find(
    (s) => s.id === "skill:project:registry-skill",
  );
  assert.ok(projectSel, "expected project registry-skill in selected");

  // Compute the same candidate's baseline score by re-running without the
  // edge in a fresh project root.
  const baselineRoot = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(baselineRoot, { recursive: true, force: true }));
  const baseline = await routeCapabilities({
    projectRoot: baselineRoot,
    request: "registry",
  });
  const baselineSel = baseline.selected.find(
    (s) => s.id === "skill:project:registry-skill",
  );
  assert.ok(baselineSel, "expected baseline registry-skill in selected");

  // Fixed +20 boost when the override target (global) is also eligible.
  assert.equal(
    projectSel.score - baselineSel.score,
    20,
    `expected +20 override boost, got delta ${projectSel.score - baselineSel.score}`,
  );
});

test("listCapabilities: project_overrides_global exposes overrides / overriddenBy metadata", async (t) => {
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        {
          from: "skill:project:registry-skill",
          relation: "project_overrides_global",
          to: "skill:project:global-registry-skill",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
    "skills/global-registry-skill/SKILL.md": `# Global Registry Skill

A second registry surface.

- tags: registry, docs
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  const projectCap = result.capabilities.find(
    (c) => c.id === "skill:project:registry-skill",
  );
  assert.ok(projectCap, "expected project registry-skill in inventory");
  const projectMeta = (projectCap as { graph?: { overrides?: string[] } }).graph;
  assert.ok(projectMeta, "project skill must expose graph metadata");
  assert.deepEqual(
    projectMeta.overrides,
    ["skill:project:global-registry-skill"],
    "project skill must list the override target under overrides",
  );

  // The override target (regardless of its discovered scope) carries
  // overriddenBy metadata; we surface that here for the global counterpart.
  const globalCap = result.capabilities.find(
    (c) => c.id === "skill:project:global-registry-skill",
  );
  assert.ok(globalCap, "expected global-registry-skill in inventory");
  const globalMeta = (globalCap as { graph?: { overriddenBy?: string[] } }).graph;
  assert.ok(globalMeta, "global counterpart must expose graph metadata");
  assert.deepEqual(
    globalMeta.overriddenBy,
    ["skill:project:registry-skill"],
    "global counterpart must list the project source under overriddenBy",
  );
});

test("resolveGraph: project_overrides_global resolver direct check — overrides metadata when both endpoints resolve", async (t) => {
  // Direct resolver sanity check — confirms the override metadata is computed
  // even when the edge points at a non-discovered capability id, by attaching
  // it via the synthesized discovered set.
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        edges: [
          {
            from: "skill:project:registry-skill",
            relation: "project_overrides_global",
            to: "skill:global:registry-skill",
          },
        ],
      }),
    ),
  );

  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:registry-skill",
      kind: "skill",
      name: "Registry Skill",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
    {
      id: "skill:global:registry-skill",
      kind: "skill",
      name: "Registry Skill",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "global" },
    },
  ];

  const result = resolveGraph({
    config: cfg,
    capabilities: discovered,
    projectId: "project:capytail",
  });

  assert.equal(result.edges.length, 1);
  const projectMeta = result.metadataByCapabilityId.get(
    "skill:project:registry-skill",
  );
  const globalMeta = result.metadataByCapabilityId.get(
    "skill:global:registry-skill",
  );
  assert.ok(projectMeta);
  assert.ok(globalMeta);
  assert.deepEqual(projectMeta.overrides, ["skill:global:registry-skill"]);
  assert.deepEqual(globalMeta.overriddenBy, ["skill:project:registry-skill"]);
});

// ---------------------------------------------------------------------------
// Phase 3 RED 2 — reducer_bypassed_always_on
// ---------------------------------------------------------------------------

test("routeCapabilities: reducer_bypassed_always_on preserves bypass metadata and never selects reducer as a normal route result", async (t) => {
  // Configure a reducer as bypass + add a reducer_bypassed_always_on graph
  // edge from the reducer id to a project skill. The reducer must NOT enter
  // selected, but the target skill must keep its baseline behavior.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          {
            from: "skill:configured:bypass-lumen",
            relation: "reducer_bypassed_always_on",
            to: "skill:project:registry-skill",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  // Query that names the reducer to confirm bypass wins.
  const result = await routeCapabilities({
    projectRoot: root,
    request: "lumen registry",
  });

  // Reducer must be reported under bypassedAlwaysOn.
  const bypassIds = result.bypassedAlwaysOn.map((b) => b.id);
  assert.ok(
    bypassIds.includes("skill:configured:bypass-lumen"),
    `expected lumen in bypassedAlwaysOn, got: ${bypassIds.join(", ")}`,
  );

  // Reducer must NEVER appear in selected.
  for (const r of result.selected) {
    assert.notEqual(
      r.id,
      "skill:configured:bypass-lumen",
      `reducer must not be selected as a normal route result`,
    );
    assert.notEqual(r.status, "bypassed_always_on");
  }

  // Reducer must not have been lifted by the bypass edge into a route boost.
  // The bypassed capability's score is not affected by the edge either.
  const projectSel = result.selected.find(
    (s) => s.id === "skill:project:registry-skill",
  );
  assert.ok(projectSel, "expected project registry-skill in selected");
  assert.ok(
    !/graph:reducer_bypassed_always_on/.test(projectSel.matched.join(" ")),
    `reducer bypass edge must not contribute a route boost reason; got: ${projectSel.matched.join(" ")}`,
  );
});

test("listCapabilities: reducer_bypassed_always_on exposes bypassedByGraph on both endpoints", async (t) => {
  // Both the reducer and the target capability must report bypassedByGraph.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          {
            from: "skill:configured:bypass-lumen",
            relation: "reducer_bypassed_always_on",
            to: "skill:project:registry-skill",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  const reducer = result.capabilities.find(
    (c) => c.id === "skill:configured:bypass-lumen",
  );
  const target = result.capabilities.find(
    (c) => c.id === "skill:project:registry-skill",
  );
  assert.ok(reducer, "expected reducer in inventory");
  assert.ok(target, "expected target in inventory");

  const reducerMeta = (reducer as { graph?: { bypassedByGraph?: boolean } }).graph;
  const targetMeta = (target as { graph?: { bypassedByGraph?: boolean } }).graph;
  assert.ok(reducerMeta, "reducer must expose graph metadata");
  assert.ok(targetMeta, "target must expose graph metadata");
  assert.equal(reducerMeta.bypassedByGraph, true);
  assert.equal(targetMeta.bypassedByGraph, true);

  // Reducer still appears under bypassedAlwaysOn semantics.
  assert.equal(reducer.status, "bypassed_always_on");
});
