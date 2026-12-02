import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { TOOL_SERVER } from "./toolNames.js";

/** A tool as the SDK's server takes it (the schemas differ per tool). */
export type AgentTool = NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>[number];

/** One chat's in-process MCP server with HomeWarden's own tools. Every call is gated like any other. */
export function homewardenServer(tools: AgentTool[]) {
  return createSdkMcpServer({ name: TOOL_SERVER, version: "1.0.0", alwaysLoad: true, tools });
}

export function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** Runs a tool body; an error of the given kind becomes a tool error the agent reads, anything else throws. */
export async function guarded(kind: abstract new (...args: never[]) => Error, fn: () => Promise<string> | string) {
  try {
    return textResult(await fn());
  } catch (err) {
    if (err instanceof kind) return { ...textResult(err.message), isError: true };
    throw err;
  }
}
