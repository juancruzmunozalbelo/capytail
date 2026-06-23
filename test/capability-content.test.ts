// Capytail v0 selected-capability-context tests.
// Phase 1 RED: import getCapabilityContent from src/router.js so the suite
// fails before any implementation lands. Mirrors the buildProject pattern
// from test/router.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getCapabilityContent,
  listCapabilities,
  routeCapabilities,
} from "../src/router.js";

// ponytail: hidden secret never to be leaked from invalid-ref paths.
const SECRET_MARKER = "capytail-test-secret-do-not-leak-7f3b";
const SECRET_FILENAME = "secret-not-for-content.txt";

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

const BASE_CONFIG = JSON.stringify({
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
  ],
});

// ponytail: keep the secret on disk so any path-traversal regression is
// observable in CI, but never read it through the public API.
const REGISTRY_MD = `# Skill Registry

- name: registry-skill
  description: A skill surfaced through the registry markdown.
  tags: [registry, docs]
`;

const SKILL_MD = `# Example Skill

A short description for the example skill. Used by tests only.

- tags: example, demo
`;

const AGENT_MD = `# SDD Design Agent

Writes technical designs from approved specs.
`;

const CONFIG_WITH_AGENT_PATH = JSON.stringify({
  sources: {
    skillRoots: ["skills"],
    skillRegistryFiles: [],
    mcpRecommendations: [],
    agents: [
      {
        id: "sdd-design",
        name: "SDD Design Agent",
        description: "Writes technical designs from approved specs.",
        tags: ["sdd", "design"],
        path: "agents/sdd-design.md",
      },
    ],
  },
  bypassAlwaysOn: [],
});

async function seedSecret(root: string): Promise<string> {
  const secretPath = join(root, "skills", "example", SECRET_FILENAME);
  await mkdir(join(root, "skills", "example"), { recursive: true });
  await writeFile(secretPath, `${SECRET_MARKER}\n`, "utf8");
  return secretPath;
}

async function assertInvalidRef(
  root: string,
  id: string,
  t: { after: (fn: () => Promise<unknown>) => void },
): Promise<void> {
  let thrown: unknown = null;
  try {
    await getCapabilityContent({ projectRoot: root, id });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, `expected getCapabilityContent to throw for id=${JSON.stringify(id)}`);
  const err = thrown as { code?: string; message?: string };
  assert.equal(
    err.code,
    "invalid-capability-reference",
    `expected code invalid-capability-reference for id=${JSON.stringify(id)}, got ${JSON.stringify(err)}`,
  );
  assert.ok(
    typeof err.message === "string" && err.message.length > 0,
    "invalid-capability-reference must include a message",
  );
  // ponytail: error envelope must not echo the secret marker.
  assert.ok(
    !String(err.message ?? "").includes(SECRET_MARKER),
    "error envelope leaked secret marker",
  );
  // ponytail: t is unused but kept for symmetry with buildProject callers.
  void t;
}

test("capytail: smoke — test runner is wired", () => {
  assert.equal(1 + 1, 2);
});

// ---------------------------------------------------------------------------
// 1. Skill success by logical ID.
// ---------------------------------------------------------------------------

test("getCapabilityContent: returns discovered SKILL.md skill by logical id with no other content", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
    // Other seeded file that must NOT appear in returned content.
    "skills/other-skill/SKILL.md": `# Other Skill\n\n${SECRET_MARKER}\n`,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await getCapabilityContent({
    projectRoot: root,
    id: "skill:project:example-skill",
  });

  assert.equal(result.id, "skill:project:example-skill");
  assert.equal(result.kind, "skill");
  assert.equal(typeof result.name, "string");
  assert.ok(result.name.length > 0);
  assert.equal(typeof result.content, "string");
  assert.ok(result.content.includes("Example Skill"));
  assert.ok(
    !result.content.includes(SECRET_MARKER),
    "skill content must not include other-skill secret marker",
  );
});

// ---------------------------------------------------------------------------
// 2. Invalid references — must not leak the seeded secret.
// ---------------------------------------------------------------------------

test("getCapabilityContent: rejects empty id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "", t);
});

test("getCapabilityContent: rejects absolute path id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "/etc/passwd", t);
  await assertInvalidRef(root, join(root, "skills/example/SKILL.md"), t);
});

test("getCapabilityContent: rejects relative path id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "skills/example/SKILL.md", t);
  await assertInvalidRef(root, "./skills/example/SKILL.md", t);
});

test("getCapabilityContent: rejects .. traversal id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "../escape", t);
  await assertInvalidRef(root, "skill:project:example/../../escape", t);
});

test("getCapabilityContent: rejects file: URL id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "file:///etc/passwd", t);
});

test("getCapabilityContent: rejects ~ home-relative id with invalid-capability-reference", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  await seedSecret(root);
  t.after(() => rm(root, { recursive: true, force: true }));

  await assertInvalidRef(root, "~/skills/example/SKILL.md", t);
});

// ---------------------------------------------------------------------------
// 3. Well-formed missing ID → undiscovered-capability.
// ---------------------------------------------------------------------------

test("getCapabilityContent: well-formed missing id fails with undiscovered-capability", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "skill:project:nonexistent-skill",
    });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "expected getCapabilityContent to throw for missing id");
  const err = thrown as { code?: string; message?: string; id?: string };
  assert.equal(err.code, "undiscovered-capability");
  assert.equal(
    err.id,
    "skill:project:nonexistent-skill",
    "undiscovered error envelope must echo the requested id",
  );
});

// ---------------------------------------------------------------------------
// 4. MCP server/tool IDs → unsupported-capability-kind.
// ---------------------------------------------------------------------------

test("getCapabilityContent: discovered mcp_server id fails with unsupported-capability-kind", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "mcp_server:configured:context7",
    });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "expected getCapabilityContent to throw for mcp_server");
  const err = thrown as { code?: string };
  assert.equal(err.code, "unsupported-capability-kind");
});

test("getCapabilityContent: discovered mcp_tool id fails with unsupported-capability-kind", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "mcp_tool:configured:context7-resolve-library-id",
    });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "expected getCapabilityContent to throw for mcp_tool");
  const err = thrown as { code?: string };
  assert.equal(err.code, "unsupported-capability-kind");
});

// ---------------------------------------------------------------------------
// 5. Bypass reducer ID → capability-unavailable.
// ---------------------------------------------------------------------------

test("getCapabilityContent: bypass reducer id fails with capability-unavailable", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "skill:configured:bypass-lumen",
    });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "expected getCapabilityContent to throw for bypass id");
  const err = thrown as { code?: string };
  assert.equal(err.code, "capability-unavailable");
});

// ---------------------------------------------------------------------------
// 6. Registry-backed skill → capability-unavailable, no registry body leak.
// ---------------------------------------------------------------------------

test("getCapabilityContent: registry file named SKILL.md still fails without leaking registry body", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: [],
        skillRegistryFiles: ["registry/SKILL.md"],
        mcpRecommendations: [],
        agents: [],
      },
      bypassAlwaysOn: [],
    }),
    "registry/SKILL.md": `# Skill Registry\n\n${SECRET_MARKER}\n- name: registry-skill\n  description: registry entry.\n`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "skill:project:registry-skill",
    });
  } catch (e) {
    thrown = e;
  }

  assert.ok(thrown, "expected registry SKILL.md to be refused");
  const err = thrown as { code?: string; message?: string };
  assert.equal(err.code, "capability-unavailable");
  assert.ok(!String(err.message ?? "").includes(SECRET_MARKER));
});

test("getCapabilityContent: registry-backed skill id fails with capability-unavailable and does not leak registry body", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    ".atl/skill-registry.md": `# Skill Registry\n\n${SECRET_MARKER}\n- name: registry-skill\n  description: registry entry.\n  tags: [registry]\n`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  let returned: unknown = undefined;
  try {
    returned = await getCapabilityContent({
      projectRoot: root,
      id: "skill:project:registry-skill",
    });
  } catch (e) {
    thrown = e;
  }

  // Either thrown OR returned value must not contain the registry secret.
  if (thrown) {
    const err = thrown as { code?: string; message?: string };
    assert.equal(err.code, "capability-unavailable");
    assert.ok(
      !String(err.message ?? "").includes(SECRET_MARKER),
      "registry-only skill error envelope leaked registry body",
    );
  } else {
    assert.fail("expected getCapabilityContent to reject registry-backed skill");
  }
  assert.equal(returned, undefined, "registry-backed skill must not resolve");
});

// ---------------------------------------------------------------------------
// Phase 2. Configured agent content paths.
// ---------------------------------------------------------------------------

test("getCapabilityContent: returns configured agent content by logical id when path is configured", async (t) => {
  const root = await buildProject({
    "capytail.config.json": CONFIG_WITH_AGENT_PATH,
    "agents/sdd-design.md": AGENT_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const beforeAgent = await readFile(join(root, "agents/sdd-design.md"), "utf8");
  const beforeConfig = await readFile(join(root, "capytail.config.json"), "utf8");

  const result = await getCapabilityContent({
    projectRoot: root,
    id: "agent:configured:sdd-design",
  });

  assert.equal(result.id, "agent:configured:sdd-design");
  assert.equal(result.kind, "agent");
  assert.equal(result.name, "SDD Design Agent");
  assert.equal(result.content, AGENT_MD);
  assert.equal(await readFile(join(root, "agents/sdd-design.md"), "utf8"), beforeAgent);
  assert.equal(await readFile(join(root, "capytail.config.json"), "utf8"), beforeConfig);
});

test("getCapabilityContent: configured agent without path fails with capability-unavailable", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "agent:configured:sdd-design",
    });
  } catch (e) {
    thrown = e;
  }

  assert.ok(thrown, "expected configured agent without path to throw");
  assert.equal((thrown as { code?: string }).code, "capability-unavailable");
});

test("getCapabilityContent: configured agent symlink escape fails without leaking outside file", async (t) => {
  const root = await buildProject({
    "capytail.config.json": CONFIG_WITH_AGENT_PATH,
  });
  const outsideDir = await mkdtemp(join(tmpdir(), "capytail-outside-"));
  const outsidePath = join(outsideDir, "sdd-design.md");
  await writeFile(outsidePath, `${SECRET_MARKER}\n`, "utf8");
  await mkdir(join(root, "agents"), { recursive: true });
  await symlink(outsidePath, join(root, "agents", "sdd-design.md"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "agent:configured:sdd-design",
    });
  } catch (e) {
    thrown = e;
  }

  assert.ok(thrown, "expected symlink-escaped agent path to throw");
  const err = thrown as { code?: string; message?: string };
  assert.equal(err.code, "capability-unavailable");
  assert.ok(!String(err.message ?? "").includes(SECRET_MARKER));
});

test("getCapabilityContent: configured agent traversal path fails without leaking outside file", async (t) => {
  const root = await buildProject({
    "capytail.config.json": JSON.stringify({
      sources: {
        skillRoots: [],
        skillRegistryFiles: [],
        mcpRecommendations: [],
        agents: [
          {
            id: "sdd-design",
            name: "SDD Design Agent",
            path: "../outside-agent.md",
          },
        ],
      },
      bypassAlwaysOn: [],
    }),
  });
  const outsidePath = join(root, "..", "outside-agent.md");
  await writeFile(outsidePath, `${SECRET_MARKER}\n`, "utf8");
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outsidePath, { force: true }));

  let thrown: unknown = null;
  try {
    await getCapabilityContent({
      projectRoot: root,
      id: "agent:configured:sdd-design",
    });
  } catch (e) {
    thrown = e;
  }

  assert.ok(thrown, "expected traversal agent path to throw");
  const err = thrown as { code?: string; message?: string };
  assert.equal(err.code, "capability-unavailable");
  assert.ok(!String(err.message ?? "").includes(SECRET_MARKER));
});

test("getCapabilityContent: agent summaries may expose source.path but never contentRef or content", async (t) => {
  const root = await buildProject({
    "capytail.config.json": CONFIG_WITH_AGENT_PATH,
    "agents/sdd-design.md": AGENT_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const listed = await listCapabilities({ projectRoot: root });
  const agent = listed.capabilities.find((c) => c.id === "agent:configured:sdd-design");

  assert.ok(agent, "expected configured agent in inventory");
  assert.equal(agent.source.path, "agents/sdd-design.md");
  assert.equal((agent as { contentRef?: unknown }).contentRef, undefined);
  assert.equal((agent as { content?: unknown }).content, undefined);
});

// ---------------------------------------------------------------------------
// 7. list/route summaries never carry contentRef or content.
// ---------------------------------------------------------------------------

test("getCapabilityContent: listCapabilities and routeCapabilities summaries still have no contentRef or content", async (t) => {
  const root = await buildProject({
    "capytail.config.json": BASE_CONFIG,
    ".atl/skill-registry.md": REGISTRY_MD,
    "skills/example/SKILL.md": SKILL_MD,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const listed = await listCapabilities({ projectRoot: root });
  for (const c of listed.capabilities) {
    assert.equal(
      (c as { contentRef?: unknown }).contentRef,
      undefined,
      `list summary for ${c.id} leaked contentRef`,
    );
    assert.equal(
      (c as { content?: unknown }).content,
      undefined,
      `list summary for ${c.id} leaked content`,
    );
  }

  const routed = await routeCapabilities({
    projectRoot: root,
    request: "context7 design",
  });
  for (const r of routed.selected) {
    assert.equal(
      (r as { contentRef?: unknown }).contentRef,
      undefined,
      `route selected ${r.id} leaked contentRef`,
    );
    assert.equal(
      (r as { content?: unknown }).content,
      undefined,
      `route selected ${r.id} leaked content`,
    );
  }
  for (const b of routed.bypassedAlwaysOn) {
    assert.equal(
      (b as { contentRef?: unknown }).contentRef,
      undefined,
      `bypassed ${b.id} leaked contentRef`,
    );
    assert.equal(
      (b as { content?: unknown }).content,
      undefined,
      `bypassed ${b.id} leaked content`,
    );
  }
});