#!/usr/bin/env node
/**
 * Same MCP registry as /mcp, over stdio for local CLI agents
 * (Claude Code, Cursor, pi-alep). Auth is the process environment: only run it
 * on the host or over SSH/Tailscale; nothing listens on a socket.
 */
'use strict';

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { buildServer } = require('./mcp-server');

(async () => {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
})().catch((err) => {
  console.error('mcp-stdio failed:', err && err.message ? err.message : err);
  process.exit(1);
});
