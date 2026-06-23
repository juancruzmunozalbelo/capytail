// Capytail v0 graph-boosted routing tests.
// Phase 2: project_has_skill, skill_uses_mcp_tool, agent_prefers_skill,
// stable repeated graph routing, and the TRIANGULATE invariant that graph
// edges must never introduce candidates that failed baseline eligibility.
//
// RED first: these tests assume graph boosts are wired into routeCapabilities.
// They will fail until src/router.ts applies boosts after baseline scoring.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { routeCapabilities } from "../src/router.js";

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

// ---------------------------------------------------------------------------
// Phase 2 RED — graph-boosted routing
// ---------------------------------------------------------------------------

test("routeCapabilities: project_has_skill boosts an eligible project skill above an equal-strength global alternative", async (t) => {
  // Both skills match identically on the request. Only the project-side edge
  // supplies the boost — global skill must not be lifted.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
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
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          {
            from: "project:capytail",
            relation: "project_has_skill",
            to: "skill:project:registry-skill",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "skill",
  });

  // The project registry-skill must be ranked first because of the boost.
  const ids = result.selected.map((s) => s.id);
  const registryIdx = ids.indexOf("skill:project:registry-skill");
  const exampleIdx = ids.indexOf("skill:project:example-skill");
  assert.ok(registryIdx >= 0, "registry-skill must be selected");
  assert.ok(exampleIdx >= 0, "example-skill must be selected");
  assert.ok(
    registryIdx < exampleIdx,
    `project_has_skill boost must rank registry-skill above example-skill (got registry=${registryIdx}, example=${exampleIdx})`,
  );

  // Boost must be reflected in the same capability's score, not compared
  // against a different skill with different baseline matches.
  const top = result.selected[0];
  assert.ok(top, "expected a top selection");
  const baselineRoot = await buildProject({
    "capytail.config.json": JSON.stringify({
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
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(baselineRoot, { recursive: true, force: true }));
  const baseline = await routeCapabilities({
    projectRoot: baselineRoot,
    request: "skill",
  });
  const baselineRegistry = baseline.selected.find(
    (s) => s.id === "skill:project:registry-skill",
  );
  assert.ok(baselineRegistry, "expected baseline registry-skill in selected");
  assert.equal(
    top.score - baselineRegistry.score,
    10,
    `expected +10 boost from project_has_skill, got delta ${top.score - baselineRegistry.score}`,
  );

  // Reason for top selection must include a compact graph:project_has_skill.
  const reasons = top.matched.join(" ");
  assert.ok(
    /graph:project_has_skill/.test(reasons),
    `top reason must include graph:project_has_skill, got: ${reasons}`,
  );
});

test("routeCapabilities: skill_uses_mcp_tool boosts an eligible MCP tool when the source skill is eligible", async (t) => {
  // The query targets the MCP server name; the linked skill pulls the tool
  // up via the +6 boost when both are above baseline.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [
          {
            id: "github",
            name: "GitHub",
            tools: ["pull_request_read", "issues_read"],
            tags: ["github", "review"],
          },
        ],
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          {
            from: "skill:project:registry-skill",
            relation: "skill_uses_mcp_tool",
            to: "mcp_tool:configured:github-pull-request-read",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "registry pull_request_read github",
    maxResults: 10,
  });

  // The boosted MCP tool must appear in selected.
  const boosted = result.selected.find(
    (s) => s.id === "mcp_tool:configured:github-pull-request-read",
  );
  assert.ok(boosted, "expected boosted MCP tool in selected");

  const baselineRoot = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [
          {
            id: "github",
            name: "GitHub",
            tools: ["pull_request_read", "issues_read"],
            tags: ["github", "review"],
          },
        ],
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(baselineRoot, { recursive: true, force: true }));
  const baseline = await routeCapabilities({
    projectRoot: baselineRoot,
    request: "registry pull_request_read github",
    maxResults: 10,
  });
  const baselineTool = baseline.selected.find(
    (s) => s.id === "mcp_tool:configured:github-pull-request-read",
  );
  assert.ok(baselineTool, "expected baseline MCP tool in selected");
  assert.equal(
    boosted.score - baselineTool.score,
    6,
    `expected +6 boost from skill_uses_mcp_tool, got delta ${boosted.score - baselineTool.score}`,
  );
  assert.ok(
    /graph:skill_uses_mcp_tool/.test(boosted.matched.join(" ")),
    `boosted reason must include graph:skill_uses_mcp_tool, got: ${boosted.matched.join(" ")}`,
  );
});

test("routeCapabilities: agent_prefers_skill boosts an eligible skill when the preferring agent is eligible", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [
          {
            id: "sdd-design",
            name: "SDD Design Agent",
            description: "Writes technical designs.",
            tags: ["sdd", "design"],
          },
        ],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          {
            from: "agent:configured:sdd-design",
            relation: "agent_prefers_skill",
            to: "skill:project:example-skill",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "example sdd",
    kinds: ["agent", "skill"],
  });

  // example-skill is matched on the "example" token; the agent_prefers_skill
  // edge boosts it by +6 when the agent is also eligible.
  const boosted = result.selected.find(
    (s) => s.id === "skill:project:example-skill",
  );
  assert.ok(boosted, "expected example-skill in selected");

  // Compute the same candidate's baseline score (without boost) by re-running
  // without the edge. We test the delta by checking the reason line carries
  // the graph tag and the score is high enough.
  assert.ok(
    /graph:agent_prefers_skill/.test(boosted.matched.join(" ")),
    `boosted reason must include graph:agent_prefers_skill, got: ${boosted.matched.join(" ")}`,
  );
  assert.ok(boosted.score >= 3 + 6, `expected baseline + 6 boost, got ${boosted.score}`);
});

test("routeCapabilities: repeated requests with graph edges return identical selected order", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [
          {
            id: "github",
            name: "GitHub",
            tools: ["pull_request_read", "issues_read"],
            tags: ["github", "review"],
          },
        ],
        agents: [
          {
            id: "sdd-design",
            name: "SDD Design Agent",
            tags: ["sdd", "design"],
          },
        ],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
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
          {
            from: "agent:configured:sdd-design",
            relation: "agent_prefers_skill",
            to: "skill:project:registry-skill",
          },
        ],
      },
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await routeCapabilities({
    projectRoot: root,
    request: "registry design github",
  });
  const second = await routeCapabilities({
    projectRoot: root,
    request: "registry design github",
  });

  assert.equal(first.selected.length, second.selected.length);
  for (let i = 0; i < first.selected.length; i++) {
    assert.equal(first.selected[i]?.id, second.selected[i]?.id);
    assert.equal(first.selected[i]?.score, second.selected[i]?.score);
    assert.deepEqual(first.selected[i]?.matched, second.selected[i]?.matched);
  }
});

// ---------------------------------------------------------------------------
// Phase 2 TRIANGULATE — graph edges must NOT introduce candidates that failed
// the baseline score threshold. The graph can only boost eligible candidates.
// ---------------------------------------------------------------------------

test("TRIANGULATE: graph edges do not introduce candidates that fail baseline eligibility", async (t) => {
  // Only one capability exists in the discovered set (the bypass reducer).
  // Everything else is reachable only via graph edges from `project:*` and
  // must NOT appear in `selected` because there is no baseline keyword match.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: [],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [
        { id: "lumen", reason: "context reducer" },
      ],
      graph: {
        projectId: "project:capytail",
        edges: [
          // edge pointing at a non-existent capability — must not invent it
          {
            from: "project:capytail",
            relation: "project_has_skill",
            to: "skill:project:phantom-skill",
          },
        ],
      },
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "anything",
  });

  assert.equal(
    result.selected.length,
    0,
    `graph edge to a non-discovered capability must not synthesize a route result; got ${result.selected.length}`,
  );
  assert.equal(
    typeof result.noMatchReason,
    "string",
    "noMatchReason must be set when graph cannot rescue zero-baseline candidates",
  );
  // Bypass reducer stays in bypassedAlwaysOn and never in selected.
  for (const r of result.selected) {
    assert.notEqual(r.status, "bypassed_always_on");
  }
});

test("TRIANGULATE: graph boost cannot elevate a candidate that did not pass the baseline score threshold", async (t) => {
  // Set up a capability whose name tokens do NOT match the request, with a
  // strong project_has_skill edge. The edge must not push it past MIN_SCORE.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [],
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
            from: "project:capytail",
            relation: "project_has_skill",
            to: "skill:project:totally-unrelated",
          },
        ],
      },
    }),
    "skills/totally-unrelated/SKILL.md": `# Totally Unrelated Skill

A skill whose tokens have nothing in common with the request.

- tags: nope, irrelevant
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "xylophone-quetzal-9999",
  });

  // Baseline scoring already dropped it; the +10 boost must not be applied
  // because the candidate never made it into the eligible set.
  const ids = result.selected.map((s) => s.id);
  assert.ok(
    !ids.includes("skill:project:totally-unrelated"),
    `graph boost must not promote a below-threshold candidate; selected ids: ${ids.join(", ")}`,
  );
});
