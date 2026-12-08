# grok-mcp-figma

A TypeScript starter for inspecting Figma layers, layouts, and design tokens from Grok 4.7 through Remote MCP Tools.

## Implementation plan

```text
Grok 4.7 → HTTPS /mcp → stateless Streamable HTTP → MCP tools → Figma REST API
```

The server registers three read-only tools through the official MCP SDK. Each call validates its input against the same schema exposed by `tools/list`, makes one Figma request, and returns JSON in an MCP text block. The full-file response can be large. Use the node tool when you already know which layers to inspect.

| Tool | Input schema | Output |
| --- | --- | --- |
| `get_figma_file` | Required `file_key: string` | Full Figma document tree and file metadata. |
| `get_figma_node` | Required `file_key: string` and `node_ids: string[]` with 1–100 entries | A map of Figma nodes with their bounds, layout attributes, and immediate children. A missing node can have a `null` entry. |
| `get_design_tokens` | Required `file_key: string` | `colors` for applied fill and stroke styles, `typography` for applied text styles, and `spatialVariables` for variable-backed auto-layout gaps and padding. |

Use the file or branch key from the Figma URL and REST node IDs such as `12:34`. A Figma link may encode a simple node ID as `12-34`; pass it as `12:34`. All tools reject extra input properties.

The token extractor matches node style references to Figma's file style metadata and includes a representative node and its actual paint or text properties. For spacing, it returns the bound variable ID, the property, and its observed value. Collection names, mode definitions, cross-library alias resolution, and unused tokens are candidates for a follow-up using the Variables API.

## Run locally

Use Node.js 22 or later. Set `FIGMA_ACCESS_TOKEN` to a Figma personal access token with `file_content:read` and access to the intended files. Set `MCP_ACCESS_TOKEN` to a separate, deployment-specific bearer token. For a local session, you can generate one with `export MCP_ACCESS_TOKEN="$(openssl rand -hex 32)"`.

```sh
npm ci
npm run build
npm start
```

The default endpoint is `http://127.0.0.1:3000/mcp`. Set `PORT` and `HOST` for your hosting platform. The endpoint expects server-to-server requests carrying `Authorization: Bearer <MCP_ACCESS_TOKEN>`.

## Connect Grok 4.7

Deploy behind an HTTPS endpoint reachable from Grok. The sample below uses the OpenAI-compatible Responses API with the Python OpenAI SDK. Set `XAI_API_KEY`, `MCP_SERVER_URL` to the deployed HTTPS URL ending in `/mcp`, and `FIGMA_FILE_KEY` to a file the server's Figma token can read. Use the deployment's `MCP_ACCESS_TOKEN` in the client environment.

```python
import os
from openai import OpenAI

client = OpenAI(api_key=os.environ["XAI_API_KEY"], base_url="https://api.x.ai/v1")
response = client.responses.create(
    model="grok-4.7",
    input=f'Find the applied design tokens in Figma file {os.environ["FIGMA_FILE_KEY"]}.',
    tools=[{
        "type": "mcp",
        "server_label": "figma",
        "server_url": os.environ["MCP_SERVER_URL"],
        "headers": {"Authorization": f'Bearer {os.environ["MCP_ACCESS_TOKEN"]}'},
    }],
)
print(response.output_text)
```

The deployment bearer token grants callers use of the configured Figma credential. Use a dedicated Figma identity or token with access to the files you intend to expose to those callers. The server returns MCP tool errors for upstream auth failures and rate limits. On Figma HTTP 429, it reports the retry delay when Figma supplies one in seconds.

## Verification plan

1. Build from a clean install and verify MCP initialization and tool discovery.
2. Call each tool with a file containing a frame, applied paint and text styles, and variable-backed spacing. Check the returned fields against Figma.
3. Check that invalid input, missing credentials, and upstream 401 and 429 responses produce actionable errors.
4. Make an authenticated Grok 4.7 request against the deployed HTTPS endpoint and confirm that the model successfully calls a tool.

[Remote MCP tools](https://docs.grok.com/developers/tools/remote-mcp) · [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [Figma REST API specification](https://github.com/figma/rest-api-spec)
