// AWB's agent-env route and MCP servers, good and bad, on one address — shared by mcp-check and account-mcp-servers.
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const TOKEN = 'Bearer right-token';
export const TOOLS = ['find_sprites', 'find_sounds'];

function fixture() {
  const server = new McpServer({ name: 'fixture', version: '1' });
  for (const tool of TOOLS) server.registerTool(tool, { description: 'x' }, async () => ({ content: [] }));
  return server;
}

/**
 * `/mcp` and `/sse` want {@link TOKEN}, `/html` is a web page, `/broken` fails, `/silent` never answers.
 * `rows(base)` are the servers the agent-env route answers with; `ended` holds the MCP sessions that were closed.
 */
export async function mcpBackend({ rows = () => [], status = 200 } = {}) {
  const sessions = new Map();
  const ended = [];
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (pathname === '/api/agent-manager/agent-env') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ env: {}, mcp_servers: rows(base) }));
    } else if (pathname === '/html') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Sign in</h1>');
    } else if (pathname === '/broken') {
      res.writeHead(500).end('secret stack trace');
    } else if (pathname === '/silent') {
      // Never answers.
    } else if (req.headers.authorization !== TOKEN) {
      res.writeHead(401).end('no');
    } else if (pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      sessions.set(transport.sessionId, transport);
      await fixture().connect(transport);
    } else if (pathname === '/messages') {
      await sessions.get(searchParams.get('sessionId')).handlePostMessage(req, res);
    } else {
      if (req.method === 'DELETE') ended.push(req.headers['mcp-session-id']);
      let transport = sessions.get(req.headers['mcp-session-id']);
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => `s-${sessions.size}`, onsessioninitialized: (id) => { sessions.set(id, transport); } });
        await fixture().connect(transport);
      }
      await transport.handleRequest(req, res);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    config: { url: base, apiKey: 'mgr-key' },
    ended,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
