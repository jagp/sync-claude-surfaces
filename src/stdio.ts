import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './tools.ts';

await buildServer().connect(new StdioServerTransport());
