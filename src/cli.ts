#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, parseCliArgs, USAGE, VERSION } from './config.js';
import { createAsOfServer } from './server.js';
import { MemoryStore } from './store.js';

export interface CliStreams {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

/**
 * Entry point. Returns an exit code for help/version/usage errors; for a
 * normal run it resolves once the stdio transport is connected and the
 * process stays alive on stdin until the client closes the pipe.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  streams: CliStreams = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  let parsed;
  try {
    parsed = parseCliArgs(argv, env);
  } catch (error) {
    if (error instanceof ConfigError) {
      streams.stderr.write(`asof-mcp: ${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (parsed.kind === 'help') {
    streams.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'version') {
    streams.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const store = new MemoryStore({
    ...parsed.config,
    warn: (message) => streams.stderr.write(`${message}\n`),
  });
  const server = createAsOfServer(store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`asof-mcp: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
