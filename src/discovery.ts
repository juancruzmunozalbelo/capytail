// Capytail v0 discovery.
// Line-based parsers for SKILL.md and registry markdown; config-only
// discovery for MCP recommendations and agents. No YAML, no glob, no
// embeddings, no LLM. v0 never writes anything — cache/refresh lives in
// a later phase.

import { readFile, readdir, stat } from "node:fs/promises";
import { join, dirname, basename, sep } from "node:path";

import type {
  AgentConfig,
  BypassConfig,
  CapytailConfig,
  McpRecommendationConfig,
} from "./config.js";
import type {
  Capability,
  CapabilityKind,
  CapabilitySummary,
  DiscoverySkippedEntry,
  DiscoverySummary,
  RoutingStatus,
  SourceScope,
} from "./types.js";

export interface DiscoveryResult {
  capabilities: Capability[];
  discovery: DiscoverySummary;
}

/** Normalize a name/id candidate: lowercase, dashes for separators. */
export function normalizeId(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Stable id for a discovered capability: kind:scope:name. */
export function capabilityId(
  kind: CapabilityKind,
  scope: SourceScope,
  name: string,
): string {
  return `${kind}:${scope}:${normalizeId(name)}`;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  "out",
]);

async function fileExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function findSkillFiles(
  rootDir: string,
  skipped: DiscoverySkippedEntry[],
): Promise<string[]> {
  const found: string[] = [];
  if (!(await fileExists(rootDir))) {
    skipped.push({ path: rootDir, reason: "missing" });
    return found;
  }
  const statResult = await stat(rootDir).catch(() => null);
  if (!statResult || !statResult.isDirectory()) {
    skipped.push({ path: rootDir, reason: "not a directory" });
    return found;
  }
  await walk(rootDir, found, skipped, 0);
  return found;
}

async function walk(
  dir: string,
  out: string[],
  skipped: DiscoverySkippedEntry[],
  depth: number,
): Promise<void> {
  // ponytail: bounded recursion; deeper skill trees are rare in v0.
  if (depth > 6) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ path: dir, reason: (err as Error).message });
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(join(dir, entry.name), out, skipped, depth + 1);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(join(dir, entry.name));
    }
  }
}

function firstHeading(markdown: string): string | undefined {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#")) {
      const heading = line.replace(/^#+\s*/, "").trim();
      if (heading.length > 0) return heading;
    }
  }
  return undefined;
}

function firstParagraph(markdown: string): string | undefined {
  const lines = markdown.split(/\r?\n/);
  let buf: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.length === 0) {
      if (buf.length > 0) break;
      continue;
    }
    // Skip headings, list bullets, and HTML-ish lines for description extraction.
    if (/^#{1,6}\s/.test(line)) {
      if (buf.length > 0) break;
      continue;
    }
    if (/^(?:tags|aliases|triggers|use_?when)\s*:/i.test(line)) {
      continue;
    }
    if (/^[-*+]\s/.test(line) || /^>\s/.test(line)) {
      if (buf.length > 0) break;
      continue;
    }
    buf.push(line);
    if (buf.join(" ").length > 280) break;
  }
  const joined = buf.join(" ").trim();
  return joined.length > 0 ? joined : undefined;
}

function splitMetadataList(value: string): string[] {
  return value
    .split(/[,\s]+/)
    .map((part) => part.trim().replace(/^[\[\(]|[\]\)]$/g, "").toLowerCase())
    .filter((part) => part.length > 0);
}

function extractListFromMarkdown(markdown: string, keys: string[]): string[] {
  const values = new Set<string>();
  const keyPattern = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`^(?:${keyPattern})\\s*:\\s*(.+)$`, "i");
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const match = re.exec(line);
    if (!match || !match[1]) continue;
    for (const part of splitMetadataList(match[1])) values.add(part);
  }
  return [...values];
}

function extractTagsFromMarkdown(markdown: string): string[] {
  return extractListFromMarkdown(markdown, ["tags"]);
}

function extractAliasesFromMarkdown(markdown: string): string[] {
  return extractListFromMarkdown(markdown, ["aliases"]);
}

function extractTriggersFromMarkdown(markdown: string): string[] {
  return extractListFromMarkdown(markdown, ["triggers"]);
}

function extractUseWhenFromMarkdown(markdown: string): string[] {
  return extractListFromMarkdown(markdown, ["use_when", "usewhen"]);
}

async function readSkillFile(
  absPath: string,
): Promise<Pick<Capability, "name" | "description" | "tags" | "aliases" | "triggers" | "useWhen">> {
  const text = await readFile(absPath, "utf8");
  const heading = firstHeading(text);
  const name = heading ?? basename(dirname(absPath));
  const description = firstParagraph(text);
  const tags = extractTagsFromMarkdown(text);
  const aliases = extractAliasesFromMarkdown(text);
  const triggers = extractTriggersFromMarkdown(text);
  const useWhen = extractUseWhenFromMarkdown(text);
  return {
    name,
    ...(description ? { description } : {}),
    tags,
    aliases,
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(useWhen.length > 0 ? { useWhen } : {}),
  };
}

interface RegistryEntry {
  name: string;
  description?: string;
  tags: string[];
  aliases: string[];
  triggers?: string[];
  useWhen?: string[];
}

function parseRegistryMarkdown(markdown: string): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  const blocks = markdown.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    let name: string | undefined;
    let description: string | undefined;
    const tags: string[] = [];
    const aliases: string[] = [];
    const triggers: string[] = [];
    const useWhen: string[] = [];
    let started = false;
    for (const line of lines) {
      if (!started && !line.startsWith("-")) continue;
      started = true;
      const kv = /^-?\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.+)$/.exec(line);
      if (kv && kv[1] && kv[2]) {
        const key = kv[1].toLowerCase();
        const value = kv[2].trim();
        if (key === "name") name = value;
        else if (key === "description") description = value;
        else if (key === "tags") tags.push(...splitMetadataList(value));
        else if (key === "aliases") aliases.push(...splitMetadataList(value));
        else if (key === "triggers") triggers.push(...splitMetadataList(value));
        else if (key === "use_when" || key === "usewhen") {
          useWhen.push(...splitMetadataList(value));
        }
      }
    }
    if (name) {
      entries.push({
        name,
        ...(description ? { description } : {}),
        tags,
        aliases,
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(useWhen.length > 0 ? { useWhen } : {}),
      });
    }
  }
  return entries;
}

async function readRegistryFile(
  absPath: string,
  skipped: DiscoverySkippedEntry[],
): Promise<RegistryEntry[]> {
  try {
    const text = await readFile(absPath, "utf8");
    return parseRegistryMarkdown(text);
  } catch (err) {
    skipped.push({ path: absPath, reason: (err as Error).message });
    return [];
  }
}

function buildMcpCapabilities(
  recs: McpRecommendationConfig[],
): Capability[] {
  const out: Capability[] = [];
  for (const rec of recs) {
    if (!rec.id || !rec.name) continue;
    const serverId = capabilityId("mcp_server", "configured", rec.id);
    const description = rec.description ?? "";
    const tags = rec.tags ?? [];
    out.push({
      id: serverId,
      kind: "mcp_server",
      name: rec.name,
      ...(description ? { description } : {}),
      tags,
      aliases: [],
      status: "recommended_only",
      source: { scope: "configured" },
      contentRef: `mcp:${rec.id}`,
    });
    for (const tool of rec.tools) {
      out.push({
        id: capabilityId("mcp_tool", "configured", `${rec.id}-${tool}`),
        kind: "mcp_tool",
        name: tool,
        ...(description ? { description } : {}),
        tags,
        aliases: [],
        status: "recommended_only",
        source: { scope: "configured" },
        parentId: serverId,
        contentRef: `mcp:${rec.id}/${tool}`,
      });
    }
  }
  return out;
}

function buildAgentCapabilities(projectRoot: string, agents: AgentConfig[]): Capability[] {
  const out: Capability[] = [];
  for (const agent of agents) {
    if (!agent.id || !agent.name) continue;
    const description = agent.description ?? "";
    const tags = agent.tags ?? [];
    out.push({
      id: capabilityId("agent", "configured", agent.id),
      kind: "agent",
      name: agent.name,
      ...(description ? { description } : {}),
      tags,
      aliases: [],
      status: "routable",
      source: {
        scope: "configured",
        ...(agent.path ? { path: agent.path } : {}),
      },
      contentRef:
        agent.path && isSafeProjectRelativePath(agent.path)
          ? join(projectRoot, agent.path)
          : `agent:${agent.id}`,
    });
  }
  return out;
}

function isSafeProjectRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.startsWith("~") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(path) &&
    !/(^|[\\/])\.\.($|[\\/])/.test(path)
  );
}

function buildBypassCapabilities(
  bypass: BypassConfig[],
): Capability[] {
  const out: Capability[] = [];
  for (const b of bypass) {
    if (!b.id) continue;
    const name = b.name ?? b.id;
    out.push({
      id: capabilityId("skill", "configured", `bypass-${b.id}`),
      kind: "skill",
      name,
      description: b.reason ?? "context reducer",
      tags: ["bypass", "always-on"],
      aliases: [b.id],
      status: "bypassed_always_on",
      source: { scope: "configured" },
      contentRef: `bypass:${b.id}`,
    });
  }
  return out;
}

/**
 * Discover capabilities for a project. Pure: no writes, no network.
 * Skipped entries describe missing configured paths.
 */
export async function discoverCapabilities(
  projectRoot: string,
  config: CapytailConfig,
): Promise<DiscoveryResult> {
  const skipped: DiscoverySkippedEntry[] = [];
  const seenSkillRoots = new Set<string>();
  const found: Capability[] = [];

  // 1. Skill roots (each may be a single SKILL.md or a tree containing them).
  for (const root of config.sources.skillRoots) {
    if (seenSkillRoots.has(root)) continue;
    seenSkillRoots.add(root);
    const absRoot = join(projectRoot, root);
    if (!(await fileExists(absRoot))) {
      skipped.push({ path: root, reason: "missing" });
      continue;
    }
    const files = await findSkillFiles(absRoot, skipped);
    for (const file of files) {
      try {
        const meta = await readSkillFile(file);
        const relPath =
          file === absRoot ? root : file.slice(absRoot.length + 1);
        found.push({
          id: capabilityId("skill", "project", meta.name),
          kind: "skill",
          name: meta.name,
          ...(meta.description ? { description: meta.description } : {}),
          tags: meta.tags,
          aliases: meta.aliases,
          ...(meta.triggers ? { triggers: meta.triggers } : {}),
          ...(meta.useWhen ? { useWhen: meta.useWhen } : {}),
          status: "routable",
          source: { scope: "project", path: relPath },
          contentRef: file,
        });
      } catch (err) {
        skipped.push({ path: file, reason: (err as Error).message });
      }
    }
  }

  // 2. Registry markdown files.
  for (const rel of config.sources.skillRegistryFiles) {
    const abs = join(projectRoot, rel);
    if (!(await fileExists(abs))) {
      skipped.push({ path: rel, reason: "missing" });
      continue;
    }
    const entries = await readRegistryFile(abs, skipped);
    for (const entry of entries) {
      found.push({
        id: capabilityId("skill", "project", entry.name),
        kind: "skill",
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        tags: entry.tags,
        aliases: entry.aliases,
        ...(entry.triggers ? { triggers: entry.triggers } : {}),
        ...(entry.useWhen ? { useWhen: entry.useWhen } : {}),
        status: "routable",
        source: { scope: "project", path: rel },
        contentRef: `registry:${entry.name}`,
      });
    }
  }

  // 3. Configured MCP recommendations (server + tools).
  found.push(...buildMcpCapabilities(config.sources.mcpRecommendations));

  // 4. Configured agents.
  found.push(...buildAgentCapabilities(projectRoot, config.sources.agents));

  // 5. Bypass reducers (always-on, not routable).
  found.push(...buildBypassCapabilities(config.bypassAlwaysOn));

  // De-duplicate by id, first occurrence wins.
  const deduped: Capability[] = [];
  const seenIds = new Set<string>();
  for (const c of found) {
    if (seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    deduped.push(c);
  }

  // Sort: status (routable/recommended_only/unavailable first, bypass last),
  // then kind, then scope (project, configured, user, global), then name, then id.
  const statusOrder: Record<RoutingStatus, number> = {
    routable: 0,
    recommended_only: 1,
    unavailable: 2,
    bypassed_always_on: 3,
  };
  const scopeOrder: Record<SourceScope, number> = {
    project: 0,
    configured: 1,
    user: 2,
    global: 3,
  };
  deduped.sort((a, b) => {
    if (statusOrder[a.status] !== statusOrder[b.status]) {
      return statusOrder[a.status] - statusOrder[b.status];
    }
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    if (scopeOrder[a.source.scope] !== scopeOrder[b.source.scope]) {
      return scopeOrder[a.source.scope] - scopeOrder[b.source.scope];
    }
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return a.id.localeCompare(b.id);
  });

  const sourceCount =
    config.sources.skillRoots.length +
    config.sources.skillRegistryFiles.length +
    (config.sources.mcpRecommendations.length > 0 ? 1 : 0) +
    (config.sources.agents.length > 0 ? 1 : 0) +
    (config.bypassAlwaysOn.length > 0 ? 1 : 0);

  return {
    capabilities: deduped,
    discovery: {
      generatedAt: new Date().toISOString(),
      cacheUsed: false,
      sourceCount,
      capabilityCount: deduped.length,
      skipped,
    },
  };
}

/** Strip `contentRef` from a Capability to produce a CapabilitySummary. */
export function summarize(c: Capability): CapabilitySummary {
  const { contentRef: _ignored, ...rest } = c;
  void _ignored;
  return rest;
}

export const __testing = {
  parseRegistryMarkdown,
  extractTagsFromMarkdown,
  extractAliasesFromMarkdown,
  extractTriggersFromMarkdown,
  extractUseWhenFromMarkdown,
};
