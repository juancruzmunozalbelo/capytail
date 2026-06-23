// Capytail v0 MCP tool surface tests.
// Phase 4: assert exported tool names, accepted input fields, and delegation
// to the core route/list APIs. Keeps handlers thin — no MCP proxying.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCapytailServer,
  startCapytailStdio,
} from "../src/mcp.js";

async function buildProject(
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "capytail-mcp-"));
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

test("mcp: factory exposes read-only tools only: capytail_route, capytail_list, capytail_get_capability", () => {
  const capytail = createCapytailServer();
  const names = [...capytail.tools.keys()].sort();
  assert.deepEqual(
    names,
    ["capytail_get_capability", "capytail_list", "capytail_route"],
  );
});

test("mcp: capytail_get_capability declares the design input schema", () => {
  const capytail = createCapytailServer();
  const getTool = capytail.tools.get("capytail_get_capability");
  assert.ok(getTool, "capytail_get_capability must be registered");
  const inputShape = getTool.inputSchema;
  assert.ok(inputShape, "capytail_get_capability must declare an inputSchema");
  const keys = Object.keys(inputShape.shape);
  assert.ok(keys.includes("projectRoot"), "get_capability must accept projectRoot");
  assert.ok(keys.includes("id"), "get_capability must accept id");
});

test("mcp: capytail_get_capability returns selected SKILL.md content", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const getTool = capytail.tools.get("capytail_get_capability");
  assert.ok(getTool);
  const handler = getTool.handler as unknown as (
    args: { projectRoot?: string; id: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const result = await handler({
    projectRoot: root,
    id: "skill:project:example-skill",
  });

  assert.equal(result.isError, undefined);
  const parsed = JSON.parse(result.content[0]!.text) as {
    id?: string;
    kind?: string;
    name?: string;
    content?: string;
  };
  assert.equal(parsed.id, "skill:project:example-skill");
  assert.equal(parsed.kind, "skill");
  assert.ok(parsed.content?.includes("Example Skill"));
});

test("mcp: capytail_get_capability returns tool error envelope for invalid and unsupported IDs", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const getTool = capytail.tools.get("capytail_get_capability");
  assert.ok(getTool);
  const handler = getTool.handler as unknown as (
    args: { projectRoot?: string; id: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  for (const [id, code] of [
    ["/etc/passwd", "invalid-capability-reference"],
    ["mcp_server:configured:context7", "unsupported-capability-kind"],
  ] as const) {
    const result = await handler({ projectRoot: root, id });
    assert.equal(result.isError, true);
    const parsed = JSON.parse(result.content[0]!.text) as {
      error?: { code?: string; message?: string; id?: string };
    };
    assert.equal(parsed.error?.code, code);
    assert.equal(parsed.error?.id, id);
    assert.ok(typeof parsed.error?.message === "string" && parsed.error.message.length > 0);
  }
});

test("mcp: capytail_get_capability returns unavailable for registry-only skills without content", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const getTool = capytail.tools.get("capytail_get_capability");
  assert.ok(getTool);
  const handler = getTool.handler as unknown as (
    args: { projectRoot?: string; id: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const result = await handler({
    projectRoot: root,
    id: "skill:project:registry-skill",
  });
  assert.equal(result.isError, true);
  const parsed = JSON.parse(result.content[0]!.text) as {
    error?: { code?: string };
    content?: string;
  };
  assert.equal(parsed.error?.code, "capability-unavailable");
  assert.equal(parsed.content, undefined);
});

test("mcp: capytail_add_skill is NOT exposed as a public tool", () => {
  const capytail = createCapytailServer();
  assert.equal(
    capytail.tools.has("capytail_add_skill"),
    false,
    "capytail_add_skill must not be exposed via MCP; use the local admin CLI instead",
  );
});



test("mcp: capytail_route accepts design input fields", () => {
  const capytail = createCapytailServer();
  const routeTool = capytail.tools.get("capytail_route");
  assert.ok(routeTool, "capytail_route must be registered");
  const inputShape = routeTool.inputSchema;
  assert.ok(inputShape, "capytail_route must declare an inputSchema");
  const keys = Object.keys(inputShape.shape);
  assert.ok(keys.includes("request"), "route must accept request");
  assert.ok(keys.includes("projectRoot"), "route must accept projectRoot");
  assert.ok(keys.includes("maxResults"), "route must accept maxResults");
  assert.ok(keys.includes("kinds"), "route must accept kinds");
  assert.ok(
    keys.includes("includeContent"),
    "route must accept includeContent (v0 future-only)",
  );
  assert.equal(keys.includes("refresh"), false, "route must not expose mutating refresh over MCP");
});

test("mcp: capytail_list accepts design input fields", () => {
  const capytail = createCapytailServer();
  const listTool = capytail.tools.get("capytail_list");
  assert.ok(listTool, "capytail_list must be registered");
  const inputShape = listTool.inputSchema;
  assert.ok(inputShape, "capytail_list must declare an inputSchema");
  const keys = Object.keys(inputShape.shape);
  assert.ok(keys.includes("projectRoot"), "list must accept projectRoot");
  assert.ok(keys.includes("kinds"), "list must accept kinds");
  assert.ok(keys.includes("status"), "list must accept status");
  assert.equal(keys.includes("refresh"), false, "list must not expose mutating refresh over MCP");
});

test("mcp: capytail_route handler delegates to routeCapabilities", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const routeTool = capytail.tools.get("capytail_route");
  assert.ok(routeTool);
  const handler = routeTool.handler as unknown as (
    args: { request: string; projectRoot?: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const result = await handler({ request: "context7", projectRoot: root });
  assert.equal(result.isError, undefined, "no error expected for context7");
  assert.equal(Array.isArray(result.content), true);
  assert.equal(result.content.length, 1);
  const parsed = JSON.parse(result.content[0]!.text) as {
    query: string;
    selected: Array<{ id: string; score: number; content?: string; contentRef?: string }>;
  };
  assert.equal(parsed.query, "context7");
  assert.ok(parsed.selected.length > 0, "expected selected entries");
  assert.ok(
    parsed.selected[0]!.id.includes("context7"),
    `expected context7 match, got ${parsed.selected[0]!.id}`,
  );
  for (const selected of parsed.selected) {
    assert.equal(selected.content, undefined);
    assert.equal(selected.contentRef, undefined);
  }
});

test("mcp: capytail_list handler delegates to listCapabilities", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const listTool = capytail.tools.get("capytail_list");
  assert.ok(listTool);
  const handler = listTool.handler as unknown as (
    args: { projectRoot?: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const result = await handler({ projectRoot: root });
  assert.equal(result.isError, undefined);
  const parsed = JSON.parse(result.content[0]!.text) as {
    capabilities: Array<{ kind: string; status: string }>;
    discovery: { capabilityCount: number };
  };
  const kinds = new Set(parsed.capabilities.map((c) => c.kind));
  assert.ok(kinds.has("skill"));
  assert.ok(kinds.has("mcp_server"));
  assert.ok(kinds.has("agent"));
  const statuses = new Set(parsed.capabilities.map((c) => c.status));
  assert.ok(statuses.has("bypassed_always_on"));
  assert.equal(
    parsed.discovery.capabilityCount,
    parsed.capabilities.length,
  );
});

test("mcp: route handler returns a tool error envelope on weak matches (noMatchReason surfaced)", async (t) => {
  const root = await buildProject({
    "capytail.config.json": SAMPLE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const capytail = createCapytailServer();
  const routeTool = capytail.tools.get("capytail_route");
  assert.ok(routeTool);
  const handler = routeTool.handler as unknown as (
    args: { request: string; projectRoot?: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const result = await handler({
    request: "xylophone-quetzal-9999",
    projectRoot: root,
  });
  // Empty matches still return a structured envelope, not a thrown error.
  assert.equal(result.isError, undefined);
  const parsed = JSON.parse(result.content[0]!.text) as {
    selected: unknown[];
    noMatchReason?: string;
  };
  assert.deepEqual(parsed.selected, []);
  assert.ok(
    typeof parsed.noMatchReason === "string" && parsed.noMatchReason.length > 0,
    "noMatchReason must be surfaced via the MCP tool",
  );
});





test("mcp: importing the module does NOT start a stdio transport", () => {
  // The factory creates an McpServer without connecting a transport.
  // If importing mcp.ts spun up stdio, the test process would hang on stdin.
  const capytail = createCapytailServer();
  assert.equal(capytail.server.isConnected(), false, "stdio must be opt-in");
});

test("mcp: startCapytailStdio exists as an opt-in entrypoint", () => {
  assert.equal(
    typeof startCapytailStdio,
    "function",
    "startCapytailStdio must be exported as the bin-time entrypoint",
  );
});
