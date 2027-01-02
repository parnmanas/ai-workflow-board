// A small stdio MCP server. `started_with` answers with the arguments and the environment the process got.
// FAIL_WITH ends it before it says anything, with that text on stderr.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

if (process.env.FAIL_WITH) {
  process.stderr.write(`starting\n\x1b[31m${process.env.FAIL_WITH}\x1b[0m\n`);
  process.exit(3);
}
const server = new McpServer({ name: 'fixture', version: '1' });
server.registerTool('started_with', { description: 'How this process was started' }, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ args: process.argv.slice(2), env: process.env }) }],
}));
await server.connect(new StdioServerTransport());
process.stdin.on('end', () => process.exit(0));
