/**
 * HomeWarden's own agent tools, served by one in-process MCP server. The SDK names them
 * mcp__<server>__<tool>. Kept apart from the tool code so the policy can import the names
 * without pulling in the tools.
 */
export const TOOL_SERVER = "homewarden";

const mcpTool = (name: string) => `mcp__${TOOL_SERVER}__${name}`;

export const REQUEST_SECRET_TOOL = mcpTool("request_secret");
export const PLACE_SECRET_TOOL = mcpTool("place_secret");
export const READ_HOST_NOTE_TOOL = mcpTool("read_host_note");
export const WRITE_HOST_NOTE_TOOL = mcpTool("write_host_note");
