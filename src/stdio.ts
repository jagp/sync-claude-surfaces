// Local stdio entry point (offline fallback; see docs/cloudflare-questions-log.md Q4).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './tools.ts';
import { openNodeStore } from './db.ts';

await buildServer(openNodeStore()).connect(new StdioServerTransport());
