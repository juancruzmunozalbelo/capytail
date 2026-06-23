// Capytail v0 router tests.
// Phase 1: inventory discovery (listCapabilities).
// Uses Node built-ins only: node:test + assert/strict + os.tmpdir + fs/promises + path.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listCapabilities, routeCapabilities } from "../src/router.js";
import { assertAllowedWrite } from "../src/safety.js";
import type {
  CapabilityKind,
  CapabilitySummary,
  RoutingStatus,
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

const SAMPLE_CONFIG = JSON.stringify(
  {
    sources: {
      skillRoots: ["skills"],
      skillRegistryFiles: [".atl/skill-registry.md"],
      mcpRecommendations: [
        {
          id: "context7",
          name: "Context7",
          tools: ["resolve-library-id", "get-library-docs"],
          description: "Fetch current library documentation.",
          tags: ["docs", "libraries", "reference"],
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
      { id: "headroom", reason: "context reducer" },
      { id: "context-mode", reason: "context reducer" },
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

test("capytail: smoke — test runner is wired", () => {
  assert.equal(1 + 1, 2);
});

test("listCapabilities: inventory includes skill, mcp_server/mcp_tool, agent, and bypassed_always_on summaries", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  // Capabilities must include the four headline kinds/statuses.
  const kinds = new Set(result.capabilities.map((c) => c.kind));
  assert.ok(kinds.has("skill"), "expected a skill in inventory");
  assert.ok(kinds.has("mcp_server"), "expected an mcp_server in inventory");
  assert.ok(kinds.has("mcp_tool"), "expected an mcp_tool in inventory");
  assert.ok(kinds.has("agent"), "expected an agent in inventory");

  const statuses = new Set(result.capabilities.map((c) => c.status));
  assert.ok(
    statuses.has("bypassed_always_on"),
    "expected bypassed_always_on entries in inventory",
  );

  // Inventory must not return full bodies / schemas by default.
  for (const c of result.capabilities) {
    assert.equal(
      (c as { contentRef?: unknown }).contentRef,
      undefined,
      `inventory summary for ${c.id} leaked contentRef`,
    );
  }

  // Discovery summary should report a non-zero capability count and sources.
  assert.ok(
    result.discovery.capabilityCount === result.capabilities.length,
    "discovery.capabilityCount must match capabilities length",
  );
  assert.ok(result.discovery.sourceCount > 0, "expected sourceCount > 0");
  assert.ok(typeof result.discovery.generatedAt === "string");
  assert.equal(result.discovery.cacheUsed, false);
});

test("listCapabilities: discovery summary reports skipped entries for missing configured paths", async (t) => {
  // Project with a config that points at roots that do not exist on disk.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills", "missing-skills"],
        skillRegistryFiles: [".atl/skill-registry.md", "missing-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root });

  const skippedPaths = result.discovery.skipped
    .map((s) => s.path)
    .filter((p): p is string => typeof p === "string");
  assert.ok(
    skippedPaths.some((p) => p.endsWith("missing-skills")),
    `expected missing skill root in skipped, got: ${JSON.stringify(skippedPaths)}`,
  );
  assert.ok(
    skippedPaths.some((p) => p.endsWith("missing-registry.md")),
    `expected missing registry in skipped, got: ${JSON.stringify(skippedPaths)}`,
  );
});

test("listCapabilities: deterministic sort by status, kind, scope, name, id", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        mcpRecommendations: [
          {
            id: "alpha",
            name: "Alpha",
            tools: ["a-tool"],
            tags: ["a"],
          },
          {
            id: "beta",
            name: "Beta",
            tools: ["b-tool"],
            tags: ["b"],
          },
        ],
        agents: [
          { id: "agent-z", name: "Agent Z", tags: [] },
          { id: "agent-a", name: "Agent A", tags: [] },
        ],
      },
      bypassAlwaysOn: [
        { id: "reducer-x", reason: "context reducer" },
      ],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await listCapabilities({ projectRoot: root });
  const second = await listCapabilities({ projectRoot: root });

  // Same input twice -> same output (modulo generatedAt).
  const normalize = (caps: CapabilitySummary[]) =>
    caps.map((c) => ({
      id: c.id,
      status: c.status,
      kind: c.kind,
      scope: c.source.scope,
      name: c.name,
    }));
  assert.deepEqual(normalize(first.capabilities), normalize(second.capabilities));

  // Bypassed entries should come after routable/recommended_only entries.
  const firstBypassed = first.capabilities.findIndex(
    (c) => c.status === "bypassed_always_on",
  );
  const lastRoutable = [...first.capabilities]
    .reverse()
    .findIndex((c) => c.status !== "bypassed_always_on");
  const lastRoutableIdx =
    lastRoutable === -1 ? -1 : first.capabilities.length - 1 - lastRoutable;
  assert.ok(firstBypassed > lastRoutableIdx, "bypassed entries must sort last");
});

test("listCapabilities: filters by kinds and status", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const onlyAgents = await listCapabilities({
    projectRoot: root,
    kinds: ["agent"] as CapabilityKind[],
  });
  assert.ok(onlyAgents.capabilities.length > 0);
  for (const c of onlyAgents.capabilities) {
    assert.equal(c.kind, "agent");
  }

  const onlyBypassed = await listCapabilities({
    projectRoot: root,
    status: ["bypassed_always_on"] as RoutingStatus[],
  });
  assert.ok(onlyBypassed.capabilities.length > 0);
  for (const c of onlyBypassed.capabilities) {
    assert.equal(c.status, "bypassed_always_on");
  }
});

// ---------------------------------------------------------------------------
// Phase 2 — Deterministic Routing
// ---------------------------------------------------------------------------

const ROUTING_CONFIG = JSON.stringify({
  sources: {
    skillRoots: ["skills"],
    skillRegistryFiles: [".atl/skill-registry.md"],
    mcpRecommendations: [
      {
        id: "context7",
        name: "Context7",
        tools: ["resolve-library-id", "get-library-docs"],
        description: "Fetch current library documentation.",
        tags: ["docs", "libraries", "reference"],
      },
    ],
    agents: [
      {
        id: "sdd-design",
        name: "SDD Design Agent",
        description: "Writes technical designs from approved specs.",
        tags: ["sdd", "design"],
      },
      {
        id: "router-agent",
        name: "Router Agent",
        description: "Routes requests to the best capability.",
        tags: ["router", "design"],
      },
    ],
  },
  bypassAlwaysOn: [
    { id: "lumen", reason: "context reducer" },
    { id: "headroom", reason: "context reducer" },
  ],
});

test("routeCapabilities: stable repeated routing returns identical selected order", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await routeCapabilities({
    projectRoot: root,
    request: "design technical spec",
  });
  const second = await routeCapabilities({
    projectRoot: root,
    request: "design technical spec",
  });

  assert.equal(first.selected.length, second.selected.length);
  for (let i = 0; i < first.selected.length; i++) {
    assert.equal(first.selected[i]?.id, second.selected[i]?.id);
    assert.equal(first.selected[i]?.score, second.selected[i]?.score);
  }
});

test("routeCapabilities: maxResults cap limits selected length", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "design docs router",
    maxResults: 2,
  });
  assert.ok(result.selected.length <= 2, `expected <= 2, got ${result.selected.length}`);
});

test("routeCapabilities: kinds filter excludes non-matching kinds from selected", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "design",
    kinds: ["agent"] as CapabilityKind[],
  });
  assert.ok(result.selected.length > 0, "expected at least one agent result");
  for (const r of result.selected) {
    assert.equal(r.kind, "agent");
  }
});

test("routeCapabilities: selected entries expose score, reason, and matched tokens", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "context7",
  });
  assert.ok(result.selected.length > 0, "expected at least one match for context7");
  for (const r of result.selected) {
    assert.equal(typeof r.score, "number");
    assert.ok(r.score >= 3, `score must meet minimum 3, got ${r.score}`);
    assert.equal(typeof r.reason, "string");
    assert.ok(r.reason.length > 0);
    assert.ok(Array.isArray(r.matched));
    assert.ok(r.matched.length > 0);
  }
});

test("routeCapabilities: MCP recommendations stay recommended_only and agents are selectable", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const mcpResult = await routeCapabilities({
    projectRoot: root,
    request: "context7",
    kinds: ["mcp_server", "mcp_tool"] as CapabilityKind[],
  });
  assert.ok(mcpResult.selected.length > 0);
  for (const r of mcpResult.selected) {
    assert.equal(r.status, "recommended_only");
  }

  const agentResult = await routeCapabilities({
    projectRoot: root,
    request: "sdd-design",
    kinds: ["agent"] as CapabilityKind[],
  });
  assert.ok(agentResult.selected.length > 0);
  for (const r of agentResult.selected) {
    assert.equal(r.kind, "agent");
  }
});

test("routeCapabilities: bypass reducers appear in bypassedAlwaysOn but never in selected", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  // The query intentionally mentions a bypass id to prove bypass wins.
  const result = await routeCapabilities({
    projectRoot: root,
    request: "lumen headroom",
  });

  assert.ok(result.bypassedAlwaysOn.length > 0, "expected bypassed reducers listed");
  for (const b of result.bypassedAlwaysOn) {
    assert.equal(b.status, "bypassed_always_on");
  }

  const bypassIds = new Set(result.bypassedAlwaysOn.map((b) => b.id));
  for (const r of result.selected) {
    assert.ok(!bypassIds.has(r.id), `selected must not contain bypass ${r.id}`);
    assert.notEqual(r.status, "bypassed_always_on");
  }
});

test("routeCapabilities: weak matches return noMatchReason and empty selected", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "xylophone-quetzal-9999",
  });
  assert.deepEqual(result.selected, []);
  assert.equal(typeof result.noMatchReason, "string");
  assert.ok(
    (result.noMatchReason ?? "").length > 0,
    "noMatchReason must explain the empty selection",
  );
});

test("routeCapabilities: output never includes contentRef on selected or bypassedAlwaysOn", async (t) => {
  const root = await buildProject({
    "capytail.config.json": ROUTING_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "context7 design",
  });
  for (const r of result.selected) {
    assert.equal(
      (r as { contentRef?: unknown }).contentRef,
      undefined,
      `selected ${r.id} leaked contentRef`,
    );
  }
  for (const b of result.bypassedAlwaysOn) {
    assert.equal(
      (b as { contentRef?: unknown }).contentRef,
      undefined,
      `bypassed ${b.id} leaked contentRef`,
    );
  }
});

// ---------------------------------------------------------------------------
// Phase 3 — Write Safety and Optional Cache Refresh
// ---------------------------------------------------------------------------

// ponytail: routers own only the cache index. SKILL.md, registry markdown,
// config, MCP, and agent-definition paths are sacred — assertions check that
// refresh never writes there.

test("safety: assertAllowedWrite permits target inside writable root", () => {
  const root = "/tmp/capytail-fake";
  assert.doesNotThrow(() =>
    assertAllowedWrite(
      `${root}/.capytail/index.json`,
      [".capytail"],
      root,
    ),
  );
});

test("safety: assertAllowedWrite refuses traversal that escapes root via '..'", () => {
  assert.throws(
    () =>
      assertAllowedWrite(
        "/tmp/capytail-fake/.capytail/../escape.json",
        [".capytail"],
        "/tmp/capytail-fake",
      ),
    /escapes|outside|allowed/i,
  );
});

test("safety: assertAllowedWrite refuses target outside any writable root", () => {
  assert.throws(
    () =>
      assertAllowedWrite(
        "/tmp/capytail-fake/other/index.json",
        [".capytail"],
        "/tmp/capytail-fake",
      ),
    /escapes|outside|allowed/i,
  );
});

test("safety: assertAllowedWrite refuses when writableRoots is empty", () => {
  assert.throws(
    () =>
      assertAllowedWrite(
        "/tmp/capytail-fake/.capytail/index.json",
        [],
        "/tmp/capytail-fake",
      ),
    /empty|writableRoots|allowed/i,
  );
});

test("listCapabilities refresh: writes only .capytail/index.json inside writable root", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      writableRoots: [".capytail"],
    }),
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await listCapabilities({ projectRoot: root, refresh: true });
  assert.ok(result.capabilities.length > 0, "expected inventory");

  const indexPath = join(root, ".capytail/index.json");
  const tmpPath = join(root, ".capytail/index.tmp");
  const text = await readFile(indexPath, "utf8");
  const parsed: { capabilities?: unknown; discovery?: unknown } = JSON.parse(text);
  assert.ok(Array.isArray(parsed.capabilities), "index.json must contain capabilities");
  assert.ok(parsed.discovery, "index.json must contain discovery summary");
  // Temp file must be cleaned up after rename.
  await assert.rejects(
    readFile(tmpPath, "utf8"),
    /ENOENT/,
    "index.tmp must not remain after refresh",
  );
});

test("listCapabilities refresh: never mutates SKILL.md, registry, config, MCP, or agent definition files", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [".atl/skill-registry.md"],
        mcpRecommendations: [
          {
            id: "context7",
            name: "Context7",
            tools: ["resolve-library-id"],
            tags: ["docs"],
          },
        ],
        agents: [
          { id: "sdd-design", name: "SDD Design Agent", tags: ["sdd"] },
        ],
      },
      bypassAlwaysOn: [],
      writableRoots: [".capytail"],
    }),
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const guarded: string[] = [
    "capytail.config.json",
    ".atl/skill-registry.md",
    "skills/example/SKILL.md",
  ];
  const before = new Map<string, string>();
  for (const rel of guarded) {
    before.set(rel, await readFile(join(root, rel), "utf8"));
  }

  await listCapabilities({ projectRoot: root, refresh: true });

  for (const rel of guarded) {
    const after = await readFile(join(root, rel), "utf8");
    assert.equal(
      after,
      before.get(rel),
      `refresh must not mutate ${rel}`,
    );
  }
});

test("listCapabilities refresh: refuses traversal escape, leaves filesystem untouched", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: [],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      // writableRoots contains a traversal entry — refresh must still refuse.
      writableRoots: [".capytail/../escape"],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  // refresh must throw rather than write outside the project root.
  await assert.rejects(
    listCapabilities({ projectRoot: root, refresh: true }),
    /escapes|outside|allowed|empty/i,
  );

  const escapePath = join(root, "escape/index.json");
  await assert.rejects(
    readFile(escapePath, "utf8"),
    /ENOENT/,
    "refresh must not have written to escaped location",
  );
});

test("listCapabilities refresh: refuses outside-root target via symlink", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), "capytail-out-"));
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: [],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      writableRoots: [".capytail"],
    }),
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  // Create .capytail as a symlink pointing outside the project root.
  await rm(join(root, ".capytail"), { recursive: true, force: true });
  await symlink(outside, join(root, ".capytail"));

  await assert.rejects(
    listCapabilities({ projectRoot: root, refresh: true }),
    /escapes|outside|allowed|symlink/i,
  );
});

test("TRIANGULATE: refresh refused when writableRoots missing entirely; in-memory list still works", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
      // writableRoots intentionally omitted.
    }),
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  // In-memory list works without refresh.
  const listed = await listCapabilities({ projectRoot: root });
  assert.ok(listed.capabilities.length > 0, "in-memory list must succeed");
  assert.equal(listed.discovery.cacheUsed, false);

  // Refresh must be refused — no .capytail/index.json should appear.
  await assert.rejects(
    listCapabilities({ projectRoot: root, refresh: true }),
    /empty|writableRoots|allowed/i,
  );
  await assert.rejects(
    readFile(join(root, ".capytail/index.json"), "utf8"),
    /ENOENT/,
    "no index.json should be written when writableRoots is empty",
  );
});

test("routeCapabilities: in-memory route unaffected by refresh refusal", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: ["skills"],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
    }),
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "example",
  });
  assert.ok(result.selected.length > 0, "in-memory route must succeed");
  assert.equal(result.discovery.cacheUsed, false);
});

test("routeCapabilities: ties on score fall back to scope, kind, name, then id", async (t) => {
  // Three configured capabilities with identical match signal: one tag match.
  // No name-token, description-token, path-token, phrase, or scope boost.
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        mcpRecommendations: [
          {
            id: "server-z",
            name: "Server Z",
            tools: ["lookup"],
            tags: ["omega"],
          },
        ],
        agents: [
          {
            id: "agent-z",
            name: "Agent Z",
            description: "config-based agent",
            tags: ["omega"],
          },
        ],
      },
      bypassAlwaysOn: [],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "omega",
  });

  assert.deepEqual(
    result.selected.map((r) => ({ kind: r.kind, score: r.score })),
    [
      { kind: "agent", score: 5 },
      { kind: "mcp_server", score: 5 },
      { kind: "mcp_tool", score: 5 },
    ],
  );
});
