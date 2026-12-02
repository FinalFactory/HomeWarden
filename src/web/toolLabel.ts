/** HomeWarden's own tools without the MCP prefix (mcp__homewarden__place_secret → place_secret); others as named. */
export function toolLabel(name: string): string {
  return name.replace(/^mcp__homewarden__/, "");
}
