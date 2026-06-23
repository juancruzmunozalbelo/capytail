// Capytail v0 capability-graph resolution tests.
// Phase 1: resolver + compact metadata + warnings.
// RED first: tests here fail before src/graph.ts and the list/discovery wiring
// exist. GREEN will introduce src/graph.ts and wire compact metadata.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listCapabilities } from "../src/router.js";
import { __testing } from "../src/config.js";
import type {
  GraphEdge,
  GraphWarning,
  CapabilitySummary,
} from "../src/types.js";

/**
 * Build an isolated temp project for an inventory scenario.
 * Returns the projectRoot absolute path. Caller is responsible for cleanup.
 */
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

const SAMPLE_CONFIG_NO_GRAPH = JSON.stringify(
  {
    sources: {
      skillRoots: ["skills"],
      skillRegistryFiles: [".atl/skill-registry.md"],
      mcpRecommendations: [
        {
          id: "github",
          name: "GitHub",
          tools: ["pull_request_read"],
          description: "Read GitHub pull requests.",
          tags: ["github", "review"],
        },
      ],
      agents: [
        {
          id: "sdd-design",
          name: "SDD Design Agent",
          description: "Writes technical designs from approved specs.",
          tags: ["sdd", "design"],
        },
      ],
    },
    bypassAlwaysOn: [
      { id: "lumen", reason: "context reducer" },
    ],
  },
  null,
  2,
);

const REGISTRY_MD = `# Skill Registry

- name: registry-skill
  description: A skill surfaced through the registry markdown.
  tags: [registry, docs]
`;

const SKILL_MD = `# Example Skill

A short description for the example skill. Used by tests only.

- tags: example, demo
`;

// ---------------------------------------------------------------------------
// Helper to read raw config back from a temp project (needed because the
// resolver needs to inspect parsed edges). Used only in direct-resolver
// tests below.
// ---------------------------------------------------------------------------

function configWithGraph(
  graph: { projectId?: string; edges: GraphEdge[] },
): string {
  return JSON.stringify(
    {
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [
          {
            id: "github",
            name: "GitHub",
            tools: ["pull_request_read"],
            tags: ["github", "review"],
          },
        ],
        agents: [
          { id: "sdd-design", name: "SDD Design Agent", tags: ["sdd", "design"] },
        ],
      },
      bypassAlwaysOn: [{ id: "lumen", reason: "context reducer" }],
      graph,
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Phase 1 — Graph Resolution + Compact Metadata
// ---------------------------------------------------------------------------

test("graph resolver: valid edge between two discovered capability IDs is retained", async (t) => {
  // Try the imported resolver from src/graph.ts — RED imports will fail.
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        edges: [
          {
            from: "skill:project:code-review",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:github-pull_request_read",
          },
        ],
      }),
    ),
  );

  // Mocked discovered capabilities matching the edge endpoints.
  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
    {
      id: "mcp_tool:configured:github-pull_request_read",
      kind: "mcp_tool",
      name: "pull_request_read",
      tags: [],
      aliases: [],
      status: "recommended_only",
      source: { scope: "configured" },
      parentId: "mcp_server:configured:github",
    },
  ];

  const result = resolveGraph({
    config: cfg,
    capabilities: discovered,
    projectId: "project:capytail",
  });

  // Edge should be retained with no warnings.
  assert.equal(result.edges.length, 1);
  assert.equal(result.warnings.length, 0);
  assert.deepEqual(result.edges[0], {
    from: "skill:project:code-review",
    relation: "skill_uses_mcp_tool",
    to: "mcp_tool:configured:github-pull_request_read",
  });
});

test("graph resolver: edges referencing an unknown capability are skipped and emit a compact warning", async (t) => {
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        edges: [
          // Valid edge — kept.
          {
            from: "skill:project:code-review",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:github-pull_request_read",
          },
          // Missing 'from' — not in discovered set.
          {
            from: "skill:project:nonexistent",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:github-pull_request_read",
          },
          // Missing 'to' — not in discovered set.
          {
            from: "skill:project:code-review",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:missing-tool",
          },
        ],
      }),
    ),
  );

  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
    {
      id: "mcp_tool:configured:github-pull_request_read",
      kind: "mcp_tool",
      name: "pull_request_read",
      tags: [],
      aliases: [],
      status: "recommended_only",
      source: { scope: "configured" },
      parentId: "mcp_server:configured:github",
    },
  ];

  const result = resolveGraph({
    config: cfg,
    capabilities: discovered,
    projectId: "project:capytail",
  });

  // Only the valid edge survives; the other two are skipped.
  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0]?.from, "skill:project:code-review");
  assert.equal(result.edges[0]?.to, "mcp_tool:configured:github-pull_request_read");

  // Exactly two warnings, each carrying the original edge + reason.
  assert.equal(result.warnings.length, 2);
  const reasons = result.warnings.map((w: GraphWarning) => w.reason);
  assert.ok(
    reasons.some((r) => /from/i.test(r)),
    `expected a 'from' warning, got: ${JSON.stringify(reasons)}`,
  );
  assert.ok(
    reasons.some((r) => /to/i.test(r)),
    `expected a 'to' warning, got: ${JSON.stringify(reasons)}`,
  );
});

test("graph resolver: graph.projectId is treated as a valid node even when not a capability", async (t) => {
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        projectId: "project:capytail",
        edges: [
          {
            from: "project:capytail",
            relation: "project_has_skill",
            to: "skill:project:code-review",
          },
        ],
      }),
    ),
  );

  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
  ];

  const result = resolveGraph({
    config: cfg,
    capabilities: discovered,
    projectId: "project:capytail",
  });

  assert.equal(result.edges.length, 1);
  assert.equal(result.warnings.length, 0);
});

test("graph resolver: builds depth-1 indexes and exposes compact per-capability metadata", async (t) => {
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        projectId: "project:capytail",
        edges: [
          {
            from: "project:capytail",
            relation: "project_has_skill",
            to: "skill:project:code-review",
          },
          {
            from: "skill:project:code-review",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:github-pull_request_read",
          },
          {
            from: "skill:project:code-review",
            relation: "project_overrides_global",
            to: "skill:global:code-review",
          },
          {
            from: "skill:configured:bypass-lumen",
            relation: "reducer_bypassed_always_on",
            to: "skill:project:code-review",
          },
        ],
      }),
    ),
  );

  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
    {
      id: "mcp_tool:configured:github-pull_request_read",
      kind: "mcp_tool",
      name: "pull_request_read",
      tags: [],
      aliases: [],
      status: "recommended_only",
      source: { scope: "configured" },
      parentId: "mcp_server:configured:github",
    },
    {
      id: "skill:global:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "global" },
    },
    {
      id: "skill:configured:bypass-lumen",
      kind: "skill",
      name: "lumen",
      tags: [],
      aliases: ["lumen"],
      status: "bypassed_always_on",
      source: { scope: "configured" },
    },
  ];

  const result = resolveGraph({
    config: cfg,
    capabilities: discovered,
    projectId: "project:capytail",
  });

  assert.equal(result.edges.length, 4);
  assert.equal(result.warnings.length, 0);

  const meta = result.metadataByCapabilityId.get("skill:project:code-review");
  assert.ok(meta, "expected metadata for project code-review");
  assert.equal(meta.relationCount, 4, "four resolved edges touch project code-review");
  assert.deepEqual(
    meta.relatedIds?.slice().sort(),
    [
      "mcp_tool:configured:github-pull_request_read",
      "skill:configured:bypass-lumen",
      "skill:global:code-review",
    ],
    "relatedIds should list related capability IDs, not project nodes",
  );
  assert.equal(meta.bypassedByGraph, true, "incoming reducer edge sets bypass flag");
  assert.deepEqual(meta.overrides, ["skill:global:code-review"]);
});

test("graph resolver: project_overrides_global produces overrides metadata when both endpoints resolve", async (t) => {
  const { resolveGraph } = await import("../src/graph.js");

  const cfg = __testing.parseConfig(
    JSON.parse(
      configWithGraph({
        edges: [
          {
            from: "skill:project:code-review",
            relation: "project_overrides_global",
            to: "skill:global:code-review",
          },
        ],
      }),
    ),
  );

  const discovered: CapabilitySummary[] = [
    {
      id: "skill:project:code-review",
      kind: "skill",
      name: "Code Review",
      tags: [],
      aliases: [],
      status: "routable",
      source: { scope: "project" },
    },
    {
      id: "skill:global:code-review",
      kind: "skill",
      name: "Code Review",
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
  const projectMeta = result.metadataByCapabilityId.get("skill:project:code-review");
  const globalMeta = result.metadataByCapabilityId.get("skill:global:code-review");
  assert.ok(projectMeta);
  assert.ok(globalMeta);
  assert.deepEqual(projectMeta.overrides, ["skill:global:code-review"]);
  assert.deepEqual(globalMeta.overriddenBy, ["skill:project:code-review"]);
});

// ---------------------------------------------------------------------------
// listCapabilities integration — compact metadata in inventory, warnings on
// the discovery summary, and explicit guard against full-graph dumps.
// ---------------------------------------------------------------------------

test("listCapabilities: inventory surfaces compact graph metadata per capability", async (t) => {
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        {
          from: "project:capytail",
          relation: "project_has_skill",
          to: "skill:project:registry-skill",
        },
        {
          from: "skill:project:registry-skill",
          relation: "skill_uses_mcp_tool",
          to: "mcp_tool:configured:github-pull-request-read",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  const registrySkill = result.capabilities.find(
    (c) => c.id === "skill:project:registry-skill",
  );
  assert.ok(registrySkill, "expected registry-skill in inventory");

  const meta = (registrySkill as { graph?: unknown }).graph as
    | { relationCount?: number; relatedIds?: string[] }
    | undefined;
  assert.ok(meta, "registry-skill must expose compact graph metadata");
  assert.equal(meta.relationCount, 2);
  assert.deepEqual(
    meta.relatedIds?.slice().sort(),
    ["mcp_tool:configured:github-pull-request-read"],
  );
});

test("listCapabilities: discovery summary exposes graph warning metadata when refs are unresolved", async (t) => {
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        // valid edge
        {
          from: "project:capytail",
          relation: "project_has_skill",
          to: "skill:project:registry-skill",
        },
        // unresolved 'from' reference
        {
          from: "skill:project:nonexistent",
          relation: "skill_uses_mcp_tool",
          to: "mcp_tool:configured:github-pull-request-read",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  // list must still succeed (route/list must not fail).
  assert.ok(result.capabilities.length > 0);

  const graphWarnings = (result.discovery as { graphWarnings?: GraphWarning[] })
    .graphWarnings;
  assert.ok(graphWarnings, "discovery summary must expose graphWarnings");
  assert.equal(graphWarnings.length, 1);
  assert.equal(graphWarnings[0]?.edge.from, "skill:project:nonexistent");
});

test("listCapabilities: inventory output never contains the full graph dump", async (t) => {
  const root = await buildProject({
    "capytail.config.json": configWithGraph({
      projectId: "project:capytail",
      edges: [
        {
          from: "project:capytail",
          relation: "project_has_skill",
          to: "skill:project:registry-skill",
        },
        {
          from: "skill:project:registry-skill",
          relation: "skill_uses_mcp_tool",
          to: "mcp_tool:configured:github-pull-request-read",
        },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  // No 'edges' array anywhere in the result shape.
  assert.equal(
    (result as { graph?: unknown }).graph,
    undefined,
    "result must not contain a top-level graph dump",
  );
  for (const c of result.capabilities) {
    const cap = c as Record<string, unknown>;
    assert.equal(
      cap.edges,
      undefined,
      `capability ${c.id} must not include edges[]`,
    );
    assert.equal(
      cap.warnings,
      undefined,
      `capability ${c.id} must not include warnings[]`,
    );
  }
});