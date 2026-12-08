import { timingSafeEqual } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import express from 'express';
import { z } from 'zod';

try {
  loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const token = process.env.PERAKO_MCP_TOKEN;
if (!token || /\s/.test(token)) {
  throw new Error('Set PERAKO_MCP_TOKEN to a non-empty bearer token without whitespace.');
}
const expectedToken = Buffer.from(token);

const database = new DatabaseSync(process.env.PERAKO_DB_PATH ?? 'expenses.db', { timeout: 1000 });
database.exec(`
  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY,
    timestamp TEXT NOT NULL,
    credit INTEGER CHECK (credit > 0),
    debit INTEGER CHECK (debit > 0),
    description TEXT NOT NULL,
    category TEXT,
    comments TEXT,
    currency TEXT NOT NULL,
    CHECK ((credit IS NULL) <> (debit IS NULL))
  ) STRICT
`);
const insertTransaction = database.prepare(`
  INSERT INTO expenses (timestamp, credit, debit, description, category, comments, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  RETURNING id
`);
const selectTransactions = database.prepare(`
  SELECT timestamp, credit, debit, description, category, comments, currency
  FROM expenses
  ORDER BY timestamp, id
`);

const amountSchema = z.int().positive();
const currencySchema = z.string().regex(/^[A-Z]{3}$/).describe('Uppercase three-letter currency code.');
const descriptionSchema = z.string().trim().min(1);
const dateSchema = z.iso.date().describe('Date of the transaction in YYYY-MM-DD format.');
const resultSchema = z.object({ id: z.int().positive() });

function saveTransaction({ timestamp, credit, debit, description, category, comments, currency }, label) {
  const { id } = insertTransaction.get(
    timestamp,
    credit ?? null,
    debit ?? null,
    description,
    category ?? null,
    comments ?? null,
    currency,
  );
  return {
    content: [{ type: 'text', text: `Saved ${label} ${id}.` }],
    structuredContent: { id },
  };
}

function formatAmount(amount, fractionDigits) {
  if (amount === null) return '';

  const digits = String(amount).padStart(fractionDigits + 1, '0');
  if (fractionDigits === 0) return digits;
  return `${digits.slice(0, -fractionDigits)}.${digits.slice(-fractionDigits)}`;
}

function escapeCsvField(value) {
  const text = value ?? '';
  // Keep spreadsheet applications from treating text cells as formulas.
  const cell = /^(?:[\t\r\n]|\s*[=+@＝＋－＠-])/u.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function exportTransactionsCsv() {
  const lines = ['Timestamp,Credit,Debit,Description,Category,Comments,Currency'];
  for (const { timestamp, credit, debit, description, category, comments, currency } of selectTransactions.iterate()) {
    const formatter = new Intl.NumberFormat('en', { style: 'currency', currency });
    const { maximumFractionDigits } = formatter.resolvedOptions();
    const fields = [
      timestamp,
      formatAmount(credit, maximumFractionDigits),
      formatAmount(debit, maximumFractionDigits),
      description,
      category,
      comments,
      currency,
    ];
    lines.push(fields.map(escapeCsvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

const mcpHandler = createMcpHandler(() => {
  const mcp = new McpServer({ name: 'perako', version: '0.1.0' });
  mcp.registerTool(
    'add_expense',
    {
      description: 'Save an expense and return its ID.',
      inputSchema: z.object({
        amount_minor: amountSchema.describe('Amount in minor units, such as 17500 for PHP 175.00.'),
        currency: currencySchema,
        description: descriptionSchema,
        spent_on: dateSchema,
      }),
      outputSchema: resultSchema,
    },
    async ({ amount_minor, currency, description, spent_on }) => saveTransaction(
      { timestamp: spent_on, debit: amount_minor, description, currency },
      'expense',
    ),
  );
  mcp.registerTool(
    'add_transaction',
    {
      description: 'Record a credit or debit and return its ID. Supply exactly one amount in minor units.',
      inputSchema: z.object({
        timestamp: dateSchema,
        credit: amountSchema.nullish().describe('Money received. For example, 17500 is PHP 175.00.'),
        debit: amountSchema.nullish().describe('Money paid. For example, 17500 is PHP 175.00.'),
        description: descriptionSchema,
        category: z.string().trim().min(1).nullish(),
        comments: z.string().trim().nullish(),
        currency: currencySchema.default('PHP'),
      }).refine(
        ({ credit, debit }) => (credit == null) !== (debit == null),
        { message: 'Supply exactly one of credit or debit.' },
      ),
      outputSchema: resultSchema,
    },
    async (transaction) => saveTransaction(transaction, 'transaction'),
  );
  mcp.registerTool(
    'export_transactions_csv',
    {
      description: 'Export all transactions in date order as transactions.csv.',
      annotations: { readOnlyHint: true },
    },
    async () => ({
      content: [{
        type: 'resource',
        resource: {
          uri: 'perako://exports/transactions.csv',
          mimeType: 'text/csv',
          text: exportTransactionsCsv(),
        },
      }],
    }),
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

const app = express();
app.enable('case sensitive routing');
app.enable('strict routing');
app.disable('x-powered-by');

app.all('/mcp', (request, response, next) => {
  if (!validateHost(request, response) || !validateOrigin(request, response)) return;
  if (!isAuthorized(request.headers.authorization)) {
    return sendJson(response, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }
  next();
}, (request, response) => handleMcp(request, response));

app.all(['/', '/healthz'], (request, response, next) => {
  if (request.method !== 'GET') {
    return sendJson(response, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
  }
  next();
});
app.get('/', (_request, response) => sendJson(response, 200, { status: 'ok' }));
app.get('/healthz', (_request, response) => {
  try {
    database.prepare('SELECT 1 FROM expenses LIMIT 1').get();
  } catch {
    return sendJson(response, 503, { status: 'unhealthy' });
  }
  sendJson(response, 200, { status: 'ok' });
});
app.use((_request, response) => sendJson(response, 404, { error: 'Not found' }));

const server = app.listen(Number(process.env.PERAKO_PORT ?? 3000), '127.0.0.1', (error) => {
  if (error) throw error;
  console.log(`Perako is listening on http://127.0.0.1:${server.address().port}`);
});
