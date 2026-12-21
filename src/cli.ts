#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, parseCliArgs, USAGE, VERSION } from './config.js';
import { MemoryError } from './errors.js';
import { INIT_USAGE, initMemoryRoot, parseInitArgs } from './init.js';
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
  if (argv[0] === 'init') {
    let parsedInit: ReturnType<typeof parseInitArgs>;
    try {
      parsedInit = parseInitArgs(argv.slice(1));
    } catch (error) {
      if (error instanceof ConfigError) {
        streams.stderr.write(`asof-mcp init: ${error.message}\n\n${INIT_USAGE}\n`);
        return 2;
      }
      throw error;
    }
    if (parsedInit.kind === 'help') {
      streams.stdout.write(`${INIT_USAGE}\n`);
      return 0;
    }
    try {
      const result = await initMemoryRoot(parsedInit.options);
      const files = result.created.filter((name) => !name.endsWith('/'));
      streams.stdout.write(formatInitResult(result, files));
      return 0;
    } catch (error) {
      if (error instanceof MemoryError) {
        streams.stderr.write(`asof-mcp init: ${error.message}\n`);
        return 2;
      }
      throw error;
    }
  }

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

function formatInitResult(result: Awaited<ReturnType<typeof initMemoryRoot>>, files: string[]): string {
  const lines: string[] = [];
  if (result.template === 'demo') {
    lines.push(`Initialized ${result.root} with the bundled field-notes demo memory: ${files.length} files copied${result.skipped.length ? `, ${result.skipped.length} existing files left untouched` : ''}.`);
    lines.push('The demo is ordinary memory data (core.md, 2 snapshots, 12 notes). Keep it as a playground or replace it with your own notes.');
  } else {
    lines.push(`Initialized a blank asof-mcp memory at ${result.root}: ${files.length} starter files${result.skipped.length ? `, ${result.skipped.length} existing files left untouched` : ''}.`);
  }
  const worker = {
    mcpServers: {
      asof: { command: 'npx', args: ['-y', 'github:tivver/asof-mcp', '--root', result.root, '--mode', 'worker'] },
    },
  };
  const curator = {
    mcpServers: {
      'asof-curator': { command: 'npx', args: ['-y', 'github:tivver/asof-mcp', '--root', result.root, '--mode', 'curator'] },
    },
  };
  lines.push('', '1) Add the worker server to your MCP client:', JSON.stringify(worker, null, 2));
  lines.push('', '2) For snapshot curation, run a separate model session with:', JSON.stringify(curator, null, 2));
  lines.push('   and give it the curator prompt: https://github.com/tivver/asof-mcp/blob/main/docs/CURATOR_PROMPT.md');
  lines.push('', 'The first npx run fetches and builds the package from GitHub (needs git and network; later runs use the cache).');
  return `${lines.join('\n')}\n`;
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
