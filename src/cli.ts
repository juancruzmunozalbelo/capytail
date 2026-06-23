#!/usr/bin/env node
// Capytail CLI.
// Runtime MCP stays read-only; mutable ingestion is local admin only.

import { pathToFileURL } from "node:url";

import { startCapytailStdio } from "./mcp.js";
import { ingestAcceptedSkill, scanSkillForIngestion } from "./skill-ingestion.js";

export interface RunCapytailCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  startMcp?: () => Promise<void>;
}

interface AddSkillArgs {
  skillPath: string;
  projectRoot: string;
  name?: string;
  allowMedium: boolean;
}

export async function runCapytailCli(
  argv = process.argv.slice(2),
  options: RunCapytailCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const command = argv[0];

  try {
    if (command === "mcp") {
      await (options.startMcp ?? startCapytailStdio)();
      return 0;
    }

    if (command === "add-skill") {
      const parsed = parseAddSkillArgs(argv.slice(1), cwd);
      if (typeof parsed === "string") {
        stderr(`${parsed}\n${usage()}`);
        return 64;
      }

      const decision = await scanSkillForIngestion({
        skillPath: parsed.skillPath,
        skillspectorPath: defaultSkillSpectorPath(env),
        allowMedium: parsed.allowMedium,
        env,
      });

      const result =
        decision.status === "allowed"
          ? await ingestAcceptedSkill(parsed.projectRoot, decision, {
              skillPath: parsed.skillPath,
              ...(parsed.name ? { name: parsed.name } : {}),
            })
          : { ...decision, status: "blocked" as const };

      stdout(`${JSON.stringify(result)}\n`);
      return 0;
    }

    stderr(usage());
    return 64;
  } catch (err) {
    stderr(`${(err as Error).message}\n`);
    return 1;
  }
}

function parseAddSkillArgs(args: string[], cwd: string): AddSkillArgs | string {
  const skillPath = args[0];
  if (!skillPath || skillPath.startsWith("--")) {
    return "missing skill path";
  }

  let projectRoot = cwd;
  let name: string | undefined;
  let allowMedium = false;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--allow-medium") {
      allowMedium = true;
      continue;
    }
    if (arg === "--project-root") {
      const value = args[i + 1];
      if (!value) return "--project-root requires a value";
      projectRoot = value;
      i += 1;
      continue;
    }
    if (arg === "--name") {
      const value = args[i + 1];
      if (!value) return "--name requires a value";
      name = value;
      i += 1;
      continue;
    }
    if (arg === "--skillspector-path") {
      return "--skillspector-path is not supported";
    }
    return `unknown option: ${arg ?? ""}`;
  }

  return {
    skillPath,
    projectRoot,
    ...(name ? { name } : {}),
    allowMedium,
  };
}

function defaultSkillSpectorPath(env: NodeJS.ProcessEnv): string {
  return `${env.HOME ?? ""}/.pi/agent/tools/skillspector/.venv/bin/skillspector`;
}

function usage(): string {
  return `Usage:\n  capytail mcp\n  capytail add-skill <path> [--project-root <dir>] [--name <name>] [--allow-medium]\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCapytailCli();
}
