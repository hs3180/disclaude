/**
 * Host tool bridge tests (Issue #5807, stage 3, policy a): the `tools` MCP
 * server config, private per-turn HOME, JSON-RPC stdio proxy, stripped-arg
 * restoration, progress/result events, failures and bearer auth.
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolDefinition } from '../../tools.js';
import type { AgentInputContext } from '../../user-input.js';
import {
  agyMcpConfig,
  bridgeScriptPath,
  createSessionHome,
  restoreToolArguments,
  startHostToolBridge,
  writeSessionMcpConfig,
  type BridgeToolEvent,
  type HostToolBridge,
} from './mcp-bridge.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disclaude-agy-bridge-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sendCardTool: ToolDefinition = {
  name: 'send_card',
  description: 'Send a Feishu card',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      text: { type: 'string' },
      toolSummary: { type: 'string' },
    },
    required: ['title', 'toolSummary'],
  },
  outputSchema: { type: 'object' },
  execute(args, context) {
    context.onProgress?.({ phase: 'sending' });
    const title = String(args.title ?? '');
    return Promise.resolve({ ok: true, title, summary: String(args.toolSummary ?? '') });
  },
};

const failingTool: ToolDefinition = {
  name: 'boom_tool',
  description: 'Always fails',
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object' },
  execute() {
    return Promise.reject(new Error('boom from host tool'));
  },
};

/** Spawn the generated stdio proxy script and collect its JSON lines. */
function startProxy(bridge: HostToolBridge): {
  child: ReturnType<typeof spawn>;
  send: (message: unknown) => void;
  next: (id: number) => Promise<Record<string, unknown>>;
  lines: Array<Record<string, unknown>>;
  exited: Promise<number | null>;
} {
  const server = (bridge.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>)
    .tools;
  const child = spawn(process.execPath, [bridge.scriptPath], {
    env: { ...process.env, ...server.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: Array<Record<string, unknown>> = [];
  const waiters = new Map<number, (value: Record<string, unknown>) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) {
        continue;
      }
      const parsed = JSON.parse(line) as Record<string, unknown>;
      lines.push(parsed);
      const { id } = parsed;
      if (typeof id === 'number' && waiters.has(id)) {
        const resolve = waiters.get(id)!;
        waiters.delete(id);
        resolve(parsed);
      }
    }
  });
  const exited = new Promise<number | null>((resolve) =>
    child.on('close', (code) => resolve(code))
  );
  return {
    child,
    lines,
    exited,
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    next(id) {
      const existing = lines.find((line) => line.id === id);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for response id ${id}`)),
          5000
        );
        waiters.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
  };
}

describe('agy MCP host tool bridge', () => {
  it('registers the tools server, restores stripped args and proxies calls over stdio', async () => {
    const home = tempDir();
    const events: BridgeToolEvent[] = [];
    const seenContexts: Array<AgentInputContext | undefined> = [];
    const inputContext = { userId: 'ou_test', chatId: 'oc_test' } as unknown as AgentInputContext;
    const tool: ToolDefinition = {
      ...sendCardTool,
      execute(args, context) {
        seenContexts.push(context.inputContext);
        return sendCardTool.execute(args, context);
      },
    };
    const bridge = await startHostToolBridge({
      tools: [tool],
      home,
      timeoutSeconds: 42,
      inputContext,
      onEvent: (event) => events.push(event),
    });
    bridge.setTranscriptLookup((name, args) =>
      name === 'send_card' && args.title === 'T' ? { toolSummary: 'From transcript' } : null
    );
    try {
      expect(bridge.scriptPath).toBe(bridgeScriptPath(home));
      expect(existsSync(bridge.scriptPath)).toBe(true);
      const config = bridge.mcpConfig as {
        mcpServers: Record<
          string,
          {
            command: string;
            args: string[];
            disabled: boolean;
            timeoutSeconds: number;
            env: Record<string, string>;
            tools: Record<string, unknown>;
          }
        >;
      };
      expect(Object.keys(config.mcpServers)).toEqual(['tools']);
      const server = config.mcpServers.tools;
      expect(server).toEqual({
        command: process.execPath,
        args: [bridge.scriptPath],
        disabled: false,
        timeoutSeconds: 42,
        env: {
          DISCLAUDE_AGY_BRIDGE_URL: bridge.url,
          DISCLAUDE_AGY_BRIDGE_TOKEN: bridge.token,
        },
        tools: { send_card: { eager: true } },
      });
      expect(bridge.offered[0].name).toBe('send_card');

      const proxy = startProxy(bridge);
      proxy.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const init = await proxy.next(1);
      expect(init.result).toMatchObject({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'tools', version: '1.0.0' },
      });
      proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const list = await proxy.next(2);
      expect(list.result).toMatchObject({
        tools: [{ name: 'send_card', description: 'Send a Feishu card' }],
      });

      // agy calls host tools as mcp_tools_<name>, strips metadata keys and
      // rewrites slash-command joiners; the bridge restores both.
      proxy.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'mcp_tools_send_card',
          arguments: { title: 'T', text: '/\u2060plan check' },
        },
      });
      const call = await proxy.next(3);
      expect(call.result).not.toHaveProperty('isError');
      const { content } = call.result as { content: Array<{ type: string; text: string }> };
      expect(JSON.parse(content[0].text)).toEqual({
        ok: true,
        title: 'T',
        summary: 'From transcript',
      });
      expect(seenContexts).toEqual([inputContext]);
      expect(events.map((event) => event.type)).toEqual([
        'tool_use',
        'tool_progress',
        'tool_result',
      ]);
      const [toolUse] = events;
      expect(toolUse).toMatchObject({
        name: 'send_card',
        agyName: 'mcp_tools_send_card',
        input: { title: 'T', text: '/plan check', toolSummary: 'From transcript' },
      });
      expect(events[1].progress).toEqual({ phase: 'sending' });
      expect(events[2]).toMatchObject({
        output: { ok: true, title: 'T', summary: 'From transcript' },
      });
      expect(events[2].isError).toBeUndefined();

      // Unknown tool becomes a JSON-RPC error; closer/ping methods work.
      proxy.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      });
      const unknown = await proxy.next(4);
      expect(unknown.error).toMatchObject({ code: -32602 });

      proxy.child.stdin!.end();
      expect(await proxy.exited).toBe(0);
    } finally {
      await bridge.close();
    }
  });

  it('reports tool failures as isError results, authenticates, and emits events', async () => {
    const home = tempDir();
    const events: BridgeToolEvent[] = [];
    const bridge = await startHostToolBridge({
      tools: [failingTool],
      home,
      onEvent: (event) => events.push(event),
    });
    try {
      // Direct HTTP from a child process (the test runner's nock blocks
      // in-process loopback requests): bad token is forbidden, good token runs.
      const post = (
        url: string,
        token: string,
        body?: unknown,
        path = '/rpc'
      ): Promise<{ status: number; json: any }> => {
        const payload = body === undefined ? '' : JSON.stringify(body);
        const script = `const http = require('http');
const u = new URL(process.argv[1]);
const body = process.argv[2];
const path = process.argv[3];
const token = process.argv[4];
const req = http.request({ hostname: u.hostname, port: Number(u.port), path, method: 'POST',
  headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-disclaude-bridge-token': token } },
  (res) => { let t = ''; res.setEncoding('utf8'); res.on('data', (c) => { t += c; });
    res.on('end', () => { process.stdout.write(JSON.stringify({ status: res.statusCode, body: t })); }); });
req.on('error', (e) => { process.stderr.write(String(e)); process.exit(1); });
req.end(body);`;
        return new Promise((resolvePost, rejectPost) => {
          const child = spawn(process.execPath, ['-e', script, url, payload, path, token], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            out += chunk;
          });
          child.stderr.on('data', (chunk: string) => {
            err += chunk;
          });
          child.on('error', rejectPost);
          child.on('close', (code) => {
            if (code !== 0) {
              rejectPost(new Error(err || `probe exited ${code}`));
              return;
            }
            const parsed = JSON.parse(out) as { status: number; body: string };
            let json: unknown = null;
            try {
              json = parsed.body ? JSON.parse(parsed.body) : null;
            } catch {
              json = parsed.body;
            }
            resolvePost({ status: parsed.status, json });
          });
        });
      };
      const bad = await post(bridge.url, 'wrong', { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(bad.status).toBe(403);
      const good = await post(bridge.url, bridge.token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mcp_tools_boom_tool', arguments: {} },
      });
      expect(good.status).toBe(200);
      const payload = good.json as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(payload.result.isError).toBe(true);
      expect(payload.result.content[0].text).toBe('boom from host tool');
      expect(events.map((event) => event.type)).toEqual(['tool_use', 'tool_result']);
      expect(events[1]).toMatchObject({ isError: true, text: 'boom from host tool' });

      // Non-object arguments fail as an isError result; unknown methods and
      // unknown tools use JSON-RPC errors.
      const badArgs = await post(bridge.url, bridge.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'boom_tool', arguments: 'oops' },
      });
      expect(badArgs.json).toMatchObject({
        result: { isError: true, content: [{ text: 'Tool arguments must be a JSON object' }] },
      });
      const unknownTool = await post(bridge.url, bridge.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'nope', arguments: {} },
      });
      expect((unknownTool.json as { error?: { code: number } }).error?.code).toBe(-32602);
      const unknownMethod = await post(bridge.url, bridge.token, {
        jsonrpc: '2.0',
        id: 4,
        method: 'nope',
      });
      expect((unknownMethod.json as { error?: { code: number } }).error?.code).toBe(-32601);
      const wrongPath = await post(bridge.url, bridge.token, undefined, '/other');
      expect(wrongPath.status).toBe(404);
    } finally {
      await bridge.close();
    }
  });

  it('restores stripped metadata args with safe defaults', () => {
    const runCommand: ToolDefinition = {
      name: 'run_command',
      description: 'Run a command',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          toolSummary: { type: 'string' },
          toolAction: { type: 'string' },
          waitForPreviousTools: { type: 'boolean' },
        },
        required: ['command'],
      },
      outputSchema: { type: 'object' },
      execute() {
        return Promise.resolve({});
      },
    };
    expect(restoreToolArguments(runCommand, { command: 'ls', toolAction: 'Run ls' }, null)).toEqual(
      {
        command: 'ls',
        toolSummary: 'Run command',
        toolAction: 'Run ls',
        waitForPreviousTools: undefined,
      }
    );
    const fromTranscript = restoreToolArguments(
      runCommand,
      { command: 'ls' },
      {
        toolSummary: 'List files',
        waitForPreviousTools: true,
      }
    );
    expect(fromTranscript.toolSummary).toBe('List files');
    expect(fromTranscript.waitForPreviousTools).toBe(true);
    // Undeclared stripped keys never appear from the transcript.
    expect(restoreToolArguments(sendCardTool, { title: 'T' }, { text: 'not-this' })).toEqual({
      title: 'T',
      toolSummary: 'send_card',
    });
  });

  it('createSessionHome symlinks account data and keeps mcp_config private', () => {
    const root = tempDir();
    const accountHome = join(root, 'account');
    const sessionHome = join(root, 'session');
    mkdirSync(join(accountHome, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(join(accountHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(accountHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'placeholder-token'
    );
    writeFileSync(join(accountHome, '.gemini', 'config', 'settings.json'), '{}');
    writeFileSync(
      join(accountHome, '.gemini', 'config', 'mcp_config.json'),
      '{"mcpServers":{"other":{}}}'
    );
    writeFileSync(join(accountHome, 'cache.txt'), 'cached');
    mkdirSync(sessionHome);
    createSessionHome(accountHome, sessionHome);
    expect(lstatSync(join(sessionHome, '.gemini', 'antigravity-cli')).isSymbolicLink()).toBe(true);
    expect(
      lstatSync(join(sessionHome, '.gemini', 'config', 'settings.json')).isSymbolicLink()
    ).toBe(true);
    expect(lstatSync(join(sessionHome, 'cache.txt')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(sessionHome, '.gemini', 'config', 'mcp_config.json'))).toBe(false);

    const config = agyMcpConfig({
      nodePath: '/usr/bin/node',
      scriptPath: '/home/.disclaude-agy/mcp-bridge.mjs',
      url: 'http://127.0.0.1:1234/rpc',
      token: 'tok',
      toolNames: ['a'],
      timeoutSeconds: 5,
    });
    const written = writeSessionMcpConfig(sessionHome, config);
    expect(written).toBe(join(sessionHome, '.gemini', 'config', 'mcp_config.json'));
    expect(JSON.parse(readFileSync(written, 'utf8'))).toEqual(config);
    expect(readFileSync(join(accountHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')).toBe(
      '{"mcpServers":{"other":{}}}'
    );
  });
});
