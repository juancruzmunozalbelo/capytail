import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { listCapabilities, routeCapabilities } from "../src/router.js";

async function buildProject(skills: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "capytail-selection-"));
  for (const [dir, body] of Object.entries(skills)) {
    const skillDir = join(root, "skills", dir);
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), body, "utf8");
  }
  return root;
}

test("selection: aliases from SKILL.md route precise requests", async (t) => {
  const root = await buildProject({
    commit: `# Commit Helper
aliases: shipit

Create structured git commits.
`,
    review: `# Code Review

Review pending code changes.
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const list = await listCapabilities({ projectRoot: root });
  const commit = list.capabilities.find((c) => c.name === "Commit Helper");
  assert.deepEqual(commit?.aliases, ["shipit"]);

  const result = await routeCapabilities({ projectRoot: root, request: "SHIPIT" });
  assert.equal(result.selected[0]?.name, "Commit Helper");
});

test("selection: trigger metadata promotes specific skills", async (t) => {
  const root = await buildProject({
    doctor: `# Doctor
triggers: debug build failure
use_when: tests fail compile

Diagnose build issues.
`,
    notes: `# Debug Build Notes

General notes for debug build failure investigation.
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const list = await listCapabilities({ projectRoot: root });
  const doctor = list.capabilities.find((c) => c.name === "Doctor");
  assert.equal(doctor?.description, "Diagnose build issues.");

  const result = await routeCapabilities({
    projectRoot: root,
    request: "DEBUG BUILD FAILURE",
    maxResults: 2,
  });

  assert.equal(result.selected[0]?.name, "Doctor");
  assert.ok(result.selected[0]?.matched.some((m) => m.startsWith("trigger:")));
});

test("selection: generic skills lose to specific skills", async (t) => {
  const root = await buildProject({
    generic: `# When to Use

Use when you need to review a pull request, create a pull request, inspect changes, or decide what workflow to use.
`,
    specific: `# Pull Request Review

Review pull request changes and prepare review feedback.
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await routeCapabilities({
    projectRoot: root,
    request: "review pull request",
    maxResults: 2,
  });

  assert.equal(result.selected[0]?.name, "Pull Request Review");
  assert.equal(result.selected[1]?.name, "When to Use");
  assert.ok(result.selected[1]?.matched.includes("generic-penalty"));
});

test("selection: repeated routes keep deterministic order", async (t) => {
  const root = await buildProject({
    changelog: `# Git Changelog
triggers: git changelog commits

Generate changelogs from git commits.
`,
    commit: `# Commit Changes

Create commits from changed files.
`,
    generic: `# Activation Contract

Use this when selecting a workflow for git commits and changelog work.
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await routeCapabilities({
    projectRoot: root,
    request: "git changelog commits",
    maxResults: 3,
  });
  const second = await routeCapabilities({
    projectRoot: root,
    request: "git changelog commits",
    maxResults: 3,
  });

  assert.deepEqual(
    second.selected.map((s) => [s.id, s.score, s.matched]),
    first.selected.map((s) => [s.id, s.score, s.matched]),
  );
  assert.equal(first.selected[0]?.name, "Git Changelog");
});
