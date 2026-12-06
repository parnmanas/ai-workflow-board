/** The account connector can read a different account from the Runtime Host credential. */
export const HOST_AWB_MCP_PREFERENCE =
  'Use the Runtime Host MCP server named `awb` for every AWB read and write (in Codex and Claude, `mcp__awb__*`). '
  + 'Report a host connection failure. Use a personal AWB connector only if the user explicitly selects it.';

export const HOST_AWB_MCP_INSTRUCTION = HOST_AWB_MCP_PREFERENCE
  + ' At the start of each work turn, call `mcp__awb__get_knowledge` for your current skill assignments unless the work order already supplies the index.'
  + ' Load applicable skills with `mcp__awb__get_skill` before using them. Include the ticket_id for ticket work or the project_id for project work in both calls.';

export function hostAwbRolePrompt(rolePrompt?: string | null): string {
  return [rolePrompt, HOST_AWB_MCP_INSTRUCTION].filter(Boolean).join('\n\n');
}
