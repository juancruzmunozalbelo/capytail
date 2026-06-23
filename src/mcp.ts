// Capytail v0 MCP tool surface.
// Thin MCP wrapper: register two tools and delegate to router APIs.

import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";

import {
  CapabilityResolutionError,
  getCapabilityContent,
  listCapabilities,
  routeCapabilities,
  type RouteCapabilitiesOptions,
} from "./router.js";
import type { CapabilityKind, RoutingStatus } from "./types.js";

export type CapytailToolHandler = (
  args: Record<string, unknown>,
) => Promise<CallToolResult>;

export interface CapytailToolEntry {
  inputSchema: z.ZodObject<Record<string, z.ZodType>>;
  handler: CapytailToolHandler;
}

export interface CapytailServer {
  server: McpServer;
  tools: Map<string, CapytailToolEntry>;
}

const KIND_SCHEMA = z.array(
  z.enum(["skill", "mcp_server", "mcp_tool", "agent"]),
);
const STATUS_SCHEMA = z.array(
  z.enum(["routable", "recommended_only", "unavailable", "bypassed_always_on"]),
);

const ROUTE_INPUT_SHAPE = {
  request: z.string(),
  projectRoot: z.string().optional(),
  maxResults: z.number().int().min(1).max(10).optional(),
  kinds: KIND_SCHEMA.optional(),
  includeContent: z.literal(false).optional(),
};

const LIST_INPUT_SHAPE = {
  projectRoot: z.string().optional(),
  kinds: KIND_SCHEMA.optional(),
  status: STATUS_SCHEMA.optional(),
};

const GET_CAPABILITY_INPUT_SHAPE = {
  projectRoot: z.string().optional(),
  id: z.string().min(1),
};

function toKinds(value: unknown): CapabilityKind[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kinds = value.filter(
    (v): v is CapabilityKind =>
      v === "skill" || v === "mcp_server" || v === "mcp_tool" || v === "agent",
  );
  return kinds.length > 0 ? kinds : undefined;
}

function toStatus(value: unknown): RoutingStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const status = value.filter(
    (v): v is RoutingStatus =>
      v === "routable" ||
      v === "recommended_only" ||
      v === "unavailable" ||
      v === "bypassed_always_on",
  );
  return status.length > 0 ? status : undefined;
}

function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

async function handleRoute(args: Record<string, unknown>): Promise<CallToolResult> {
  const request = typeof args.request === "string" ? args.request : "";
  const projectRoot =
    typeof args.projectRoot === "string" && args.projectRoot.length > 0
      ? args.projectRoot
      : process.cwd();
  const maxResults =
    typeof args.maxResults === "number" ? args.maxResults : undefined;
  const kinds = toKinds(args.kinds);
  const routeOptions: RouteCapabilitiesOptions = {
    projectRoot,
    request,
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(kinds ? { kinds } : {}),
  };
  const result = await routeCapabilities(routeOptions);

  return ok(result);
}

async function handleList(args: Record<string, unknown>): Promise<CallToolResult> {
  const projectRoot =
    typeof args.projectRoot === "string" && args.projectRoot.length > 0
      ? args.projectRoot
      : process.cwd();
  const kinds = toKinds(args.kinds);
  const status = toStatus(args.status);
  const options = {
    projectRoot,
    ...(kinds ? { kinds } : {}),
    ...(status ? { status } : {}),
    refresh: false,
  };
  return ok(await listCapabilities(options));
}

async function handleGetCapability(
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const projectRoot =
    typeof args.projectRoot === "string" && args.projectRoot.length > 0
      ? args.projectRoot
      : process.cwd();
  const id = typeof args.id === "string" ? args.id : "";

  try {
    return ok(await getCapabilityContent({ projectRoot, id }));
  } catch (err) {
    if (err instanceof CapabilityResolutionError) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: {
                code: err.code,
                message: err.message,
                id: err.id,
              },
            }),
          },
        ],
      };
    }
    throw err;
  }
}

export function createCapytailServer(): CapytailServer {
  const server = new McpServer(
    { name: "capytail", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  const tools = new Map<string, CapytailToolEntry>();

  server.tool(
    "capytail_route",
    "Route a request to matching local capabilities.",
    ROUTE_INPUT_SHAPE,
    (args) => handleRoute(args),
  );
  tools.set("capytail_route", {
    inputSchema: z.object(ROUTE_INPUT_SHAPE),
    handler: handleRoute,
  });

  server.tool(
    "capytail_list",
    "List local capabilities without full bodies or schemas.",
    LIST_INPUT_SHAPE,
    (args) => handleList(args),
  );
  tools.set("capytail_list", {
    inputSchema: z.object(LIST_INPUT_SHAPE),
    handler: handleList,
  });

  server.tool(
    "capytail_get_capability",
    "Return full local content for one discovered skill or agent capability.",
    GET_CAPABILITY_INPUT_SHAPE,
    (args) => handleGetCapability(args),
  );
  tools.set("capytail_get_capability", {
    inputSchema: z.object(GET_CAPABILITY_INPUT_SHAPE),
    handler: handleGetCapability,
  });

  return { server, tools };
}

export async function startCapytailStdio(): Promise<void> {
  const { server } = createCapytailServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startCapytailStdio();
}
