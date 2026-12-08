import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  ToolSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const fileInput = z.strictObject({
  file_key: z.string().min(1).max(128).regex(/^[A-Za-z0-9]+$/)
    .describe("Figma file or branch key from the design URL."),
});
const nodeInput = fileInput.extend({
  node_ids: z.array(z.string().max(256).regex(/^(?:I)?\d+:\d+(?:;\d+:\d+)*$/))
    .min(1).max(100)
    .describe("Figma API node IDs, such as 12:34."),
});

const tools = [
  {
    name: "get_figma_file",
    description: "Fetch the full Figma document tree and file metadata.",
    inputSchema: z.toJSONSchema(fileInput),
  },
  {
    name: "get_figma_node",
    description: "Fetch selected layers, including bounds, layout attributes, and immediate children.",
    inputSchema: z.toJSONSchema(nodeInput),
  },
  {
    name: "get_design_tokens",
    description: "Extract applied paint and text styles and variable-backed auto-layout spacing.",
    inputSchema: z.toJSONSchema(fileInput),
  },
].map((tool): Tool => ({
  ...tool,
  inputSchema: ToolSchema.shape.inputSchema.parse(tool.inputSchema),
  annotations: { readOnlyHint: true, openWorldHint: true },
}));

class FigmaError extends Error {}

function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

const figmaAccessToken = requiredEnv("FIGMA_ACCESS_TOKEN");
const mcpAccessToken = requiredEnv("MCP_ACCESS_TOKEN");
const expectedToken = createHash("sha256").update(mcpAccessToken).digest();

function isAuthorized(authorization: string | undefined) {
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  return token !== undefined && timingSafeEqual(
    createHash("sha256").update(token).digest(),
    expectedToken,
  );
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

async function fetchFigma(url: URL, cancellation: AbortSignal) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(20_000)]);
  const response = await fetch(url, {
    headers: { "X-Figma-Token": figmaAccessToken },
    redirect: "error",
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    switch (response.status) {
      case 401:
        throw new FigmaError("Figma rejected FIGMA_ACCESS_TOKEN (401). Check that the token is valid.");
      case 403:
        throw new FigmaError("Figma denied access (403). Check the token, its file_content:read scope, and file permissions.");
      case 404:
        throw new FigmaError("Figma could not find the requested file (404).");
      case 429: {
        const retryAfter = response.headers.get("retry-after");
        const wait = retryAfter && /^\d{1,10}$/.test(retryAfter)
          ? ` Retry after ${retryAfter} seconds.`
          : " Retry later.";
        throw new FigmaError(`Figma rate limit reached (429).${wait}`);
      }
      default:
        throw new FigmaError(`Figma returned HTTP ${response.status}.`);
    }
  }

  const data = asObject(await response.json());
  if (!data) throw new FigmaError("Figma returned an unexpected response.");
  return data;
}

const spacingProperties = [
  "itemSpacing", "counterAxisSpacing",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
] as const;

function extractDesignTokens(file: Record<string, unknown>) {
  const document = asObject(file.document);
  if (!document) throw new FigmaError("Figma returned a file without a document tree.");

  const styles = asObject(file.styles);
  const colors = new Map<string, object>();
  const typography = new Map<string, object>();
  const spatialVariables = new Map<string, object>();
  const nodes: unknown[] = [document];

  while (nodes.length > 0) {
    const node = asObject(nodes.pop());
    if (!node || typeof node.id !== "string") continue;

    const styleRefs = asObject(node.styles);
    for (const role of ["fill", "stroke", "text"] as const) {
      const styleId = styleRefs?.[role];
      if (typeof styleId !== "string") continue;
      const metadata = asObject(styles?.[styleId]);
      if (role === "text") {
        if (metadata?.styleType === "TEXT" && asObject(node.style) && !typography.has(styleId)) {
          typography.set(styleId, { styleId, metadata, exampleNodeId: node.id, style: node.style });
        }
      } else {
        const paints = role === "fill" ? node.fills : node.strokes;
        const key = JSON.stringify([styleId, role]);
        if (metadata?.styleType === "FILL" && Array.isArray(paints) && !colors.has(key)) {
          colors.set(key, { styleId, role, metadata, exampleNodeId: node.id, paints });
        }
      }
    }

    const bindings = asObject(node.boundVariables);
    for (const property of spacingProperties) {
      const alias = asObject(bindings?.[property]);
      const value = node[property];
      if (alias?.type !== "VARIABLE_ALIAS" || typeof alias.id !== "string" || typeof value !== "number") continue;
      // One example per observed value keeps tokens distinct across variable modes.
      const key = JSON.stringify([alias.id, property, value]);
      if (!spatialVariables.has(key)) {
        spatialVariables.set(key, { variableId: alias.id, property, value, exampleNodeId: node.id });
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) nodes.push(child);
    }
  }

  return {
    colors: [...colors.values()],
    typography: [...typography.values()],
    spatialVariables: [...spatialVariables.values()],
  };
}

function createMcpServer() {
  const mcp = new Server(
    { name: "grok-mcp-figma", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const { name, arguments: args } = params;
    if (!tools.some((tool) => tool.name === name)) {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool.");
    }

    try {
      const nodeArgs = name === "get_figma_node" ? nodeInput.parse(args) : undefined;
      const { file_key } = nodeArgs ?? fileInput.parse(args);
      const url = new URL(`https://api.figma.com/v1/files/${file_key}`);
      if (nodeArgs) {
        url.pathname += "/nodes";
        url.searchParams.set("ids", nodeArgs.node_ids.join(","));
        url.searchParams.set("depth", "1");
      }

      const data = await fetchFigma(url, signal);
      const result = name === "get_design_tokens" ? extractDesignTokens(data) : data;
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new McpError(ErrorCode.InvalidParams, "Tool arguments do not match the input schema.");
      }
      if (signal.aborted) throw signal.reason;
      const message = error instanceof FigmaError
        ? error.message
        : "Unable to complete the Figma request. Check connectivity or retry.";
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  });
  return mcp;
}

const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535.");
}

const http = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.url?.split("?", 1)[0] !== "/mcp") {
    res.writeHead(404).end();
    return;
  }

  // This endpoint is for server-to-server traffic.
  if (req.headers.origin !== undefined) {
    res.writeHead(403).end();
    return;
  }
  if (!isAuthorized(req.headers.authorization)) {
    res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }

  const mcp = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.once("close", () => {
    void mcp.close().catch(() => console.error("Failed to close MCP connection."));
  });

  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    console.error("MCP request failed.");
    if (res.headersSent) {
      res.destroy();
    } else {
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: ErrorCode.InternalError, message: "Internal server error." },
        id: null,
      }));
    }
  }
});

http.listen(port, process.env.HOST ?? "127.0.0.1", () => {
  console.error(`grok-mcp-figma listening on port ${port} at /mcp`);
});
