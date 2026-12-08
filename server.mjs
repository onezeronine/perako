import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const token = process.env.PERAKO_MCP_TOKEN;
if (!token || /\s/.test(token)) {
  throw new Error('Set PERAKO_MCP_TOKEN to a non-empty bearer token without whitespace.');
}
const expectedToken = Buffer.from(token);

const database = new DatabaseSync(process.env.PERAKO_DB_PATH ?? 'expenses.db', { timeout: 1000 });
database.exec(`
  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency TEXT NOT NULL,
    description TEXT NOT NULL,
    spent_on TEXT NOT NULL
  ) STRICT
`);
const insertExpense = database.prepare(`
  INSERT INTO expenses (amount_minor, currency, description, spent_on)
  VALUES (?, ?, ?, ?)
  RETURNING id
`);

const mcpHandler = createMcpHandler(() => {
  const mcp = new McpServer({ name: 'perako', version: '0.1.0' });
  mcp.registerTool(
    'add_expense',
    {
      description: 'Save an expense and return its ID.',
      inputSchema: z.object({
        amount_minor: z.int().positive().describe('Amount in minor units, such as 17500 for PHP 175.00.'),
        currency: z.string().regex(/^[A-Z]{3}$/).describe('Uppercase three-letter currency code.'),
        description: z.string().trim().min(1),
        spent_on: z.iso.date().describe('Date of the expense in YYYY-MM-DD format.'),
      }),
      outputSchema: z.object({ id: z.int().positive() }),
    },
    async ({ amount_minor, currency, description, spent_on }) => {
      const { id } = insertExpense.get(amount_minor, currency, description, spent_on);
      return {
        content: [{ type: 'text', text: `Saved expense ${id}.` }],
        structuredContent: { id },
      };
    },
  );
  return mcp;
});

const allowedHosts = ['localhost', '127.0.0.1'];
if (process.env.PERAKO_PUBLIC_HOST) {
  allowedHosts.push(process.env.PERAKO_PUBLIC_HOST);
}
const validateHost = hostHeaderValidation(allowedHosts);
const validateOrigin = originValidation(allowedHosts);
const handleMcp = toNodeHandler(mcpHandler);

function isAuthorized(authorization = '') {
  const match = /^Bearer (\S+)$/i.exec(authorization);
  if (!match) return false;

  const suppliedToken = Buffer.from(match[1]);
  return suppliedToken.length === expectedToken.length && timingSafeEqual(suppliedToken, expectedToken);
}

function sendJson(response, statusCode, body, headers = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  const [path] = request.url.split('?', 1);

  if (path === '/mcp') {
    if (!validateHost(request, response) || !validateOrigin(request, response)) return;
    if (!isAuthorized(request.headers.authorization)) {
      return sendJson(response, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    void handleMcp(request, response);
    return;
  }

  if (path !== '/' && path !== '/healthz') {
    return sendJson(response, 404, { error: 'Not found' });
  }
  if (request.method !== 'GET') {
    return sendJson(response, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
  }
  if (path === '/healthz') {
    try {
      database.prepare('SELECT 1 FROM expenses LIMIT 1').get();
    } catch {
      return sendJson(response, 503, { status: 'unhealthy' });
    }
  }

  sendJson(response, 200, { status: 'ok' });
});

server.listen(Number(process.env.PERAKO_PORT ?? 3000), '127.0.0.1', () => {
  console.log(`Perako is listening on http://127.0.0.1:${server.address().port}`);
});
