/**
 * Host tool bridge for agy's TUI (Issue #5807, stage 3, policy a).
 *
 * agy's own tools stay enabled (`--mode auto`), and disclaude business tools
 * are offered through agy's MCP support under a server named `tools` (agy
 * exposes them to the model as `mcp_tools_<name>`). agy reads
 * `$HOME/.gemini/config/mcp_config.json`; each turn gets its own HOME built
 * by {@link createSessionHome} with every account entry symlinked through
 * and only `config/mcp_config.json` private, so concurrent turns can register
 * different tool sets while sharing login, conversations and caches.
 *
 * Because agy spawns MCP servers as stdio processes while disclaude's tool
 * definitions live in-process, this module runs a small loopback HTTP
 * JSON-RPC server on 127.0.0.1 with a random bearer token and writes a tiny
 * generated stdio script that forwards each stdin line to it. Tool
 * executions go through `ToolDefinition.execute` with validation and result
 * rendering identical to other providers, and are reported back as
 * tool_use / tool_progress / tool_result events for the Feishu transcript.
 */

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { renderToolResult, type ToolImage } from '../../tool-result.js';
import type { ToolDefinition } from '../../tools.js';
import type { AgentInputContext } from '../../user-input.js';
import { restoreSlashCommands } from './cloak.js';
import { AGY_STRIPPED_ARGS } from './transcript.js';
import {
  MCP_SERVER,
  agyFunctionName,
  bareToolName,
  shortenTools,
  type OfferableTool,
} from './tool-names.js';

export const BRIDGE_SCRIPT_NAME = 'mcp-bridge.mjs';
export const DEFAULT_BRIDGE_CALL_SECONDS = 15 * 60 + 60;

/** Path of the generated stdio bridge script inside an isolated agy home. */
export function bridgeScriptPath(home: string): string {
  return join(home, '.disclaude-agy', BRIDGE_SCRIPT_NAME);
}

/** The stdio proxy script written by {@link startHostToolBridge}. */
export const BRIDGE_SCRIPT_SOURCE = [
  "import http from 'node:http';",
  "import readline from 'node:readline';",
  '',
  "const url = new URL(process.env.DISCLAUDE_AGY_BRIDGE_URL || 'http://127.0.0.1:1/rpc');",
  "const token = process.env.DISCLAUDE_AGY_BRIDGE_TOKEN || '';",
  'let pending = 0;',
  'let closed = false;',
  'let exiting = false;',
  'function maybeExit() {',
  '  if (!closed || pending > 0 || exiting) return;',
  '  exiting = true;',
  '  setTimeout(() => process.exit(0), 25);',
  '}',
  'function send(obj) {',
  '  try { process.stdout.write(JSON.stringify(obj) + "\\n"); } catch {}',
  '}',
  'function handle(line) {',
  '  const text = line.trim();',
  '  if (!text) return;',
  '  pending++;',
  '  const headers = {',
  '    "content-type": "application/json",',
  '    "content-length": Buffer.byteLength(text),',
  '    "x-disclaude-bridge-token": token,',
  '  };',
  '  const req = http.request({',
  '    hostname: url.hostname,',
  '    port: Number(url.port),',
  "    path: url.pathname || '/rpc',",
  "    method: 'POST',",
  '    headers,',
  '  }, (res) => {',
  '    let body = "";',
  "    res.setEncoding('utf8');",
  "    res.on('data', (chunk) => { body += chunk; });",
  "    res.on('end', () => {",
  '      pending--;',
  '      if (res.statusCode >= 200 && res.statusCode < 300) {',
  '        if (body) {',
  '          try {',
  '            const parsed = JSON.parse(body);',
  '            if (Array.isArray(parsed)) { for (const item of parsed) send(item); }',
  '            else send(parsed);',
  '          } catch {}',
  '        }',
  '      } else {',
  '        let id;',
  '        try { id = JSON.parse(text).id; } catch {}',
  '        if (id !== undefined && id !== null) {',
  '          send({ jsonrpc: "2.0", id, error: { code: -32000, message: "disclaude tool bridge HTTP " + res.statusCode } });',
  '        }',
  '      }',
  '      maybeExit();',
  '    });',
  '  });',
  "  req.on('error', (error) => {",
  '    pending--;',
  '    let id;',
  '    try { id = JSON.parse(text).id; } catch {}',
  '    if (id !== undefined && id !== null) {',
  '      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "disclaude tool bridge unreachable: " + (error && error.message ? error.message : String(error)) } });',
  '    }',
  '    maybeExit();',
  '  });',
  '  req.end(text);',
  '}',
  'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
  "rl.on('line', handle);",
  "rl.on('close', () => { closed = true; maybeExit(); });",
].join('\n');

export interface BridgeToolEvent {
  type: 'tool_use' | 'tool_progress' | 'tool_result';
  id: string;
  /** Original disclaude tool name. */
  name: string;
  /** Name agy exposes to the model (`mcp_tools_<short>`). */
  agyName: string;
  input?: Record<string, unknown>;
  progress?: unknown;
  output?: unknown;
  text?: string;
  isError?: boolean;
}

export interface StartHostToolBridgeOptions {
  tools: readonly ToolDefinition[];
  /** Isolated agy home; the stdio script is written below it. */
  home: string;
  timeoutSeconds?: number;
  callTimeoutMs?: number;
  signal?: AbortSignal;
  inputContext?: AgentInputContext;
  onEvent?: (event: BridgeToolEvent) => void;
  /** Node binary for the MCP server command; defaults to process.execPath. */
  nodePath?: string;
}

export interface HostToolBridge {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly scriptPath: string;
  readonly offered: OfferableTool[];
  /** agy mcp_config.json content for this bridge. */
  readonly mcpConfig: Record<string, unknown>;
  setSignal(signal: AbortSignal | undefined): void;
  setInputContext(context: AgentInputContext | undefined): void;
  /** Optional lookup of the model's full arguments from agy's transcript. */
  setTranscriptLookup(
    lookup:
      | ((name: string, args: Record<string, unknown>) => Record<string, unknown> | null)
      | undefined
  ): void;
  close(): Promise<void>;
}

/**
 * Restore arguments agy strips/modifies before calling MCP tools:
 * metadata parameters agy removed (toolSummary, …) come back from the
 * transcript or get a safe default, and U+2060 slash-command joiners added
 * to the prompt are removed recursively.
 */
export function restoreToolArguments(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  transcriptArgs?: Record<string, unknown> | null
): Record<string, unknown> {
  let next = { ...args };
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: unknown };
  const properties = schema.properties ?? {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of AGY_STRIPPED_ARGS) {
    const declared = Object.hasOwn(properties, key) || required.includes(key);
    if (!declared) {
      continue;
    }
    const present =
      key === 'toolSummary'
        ? typeof next.toolSummary === 'string' && next.toolSummary.trim() !== ''
        : next[key] !== undefined;
    if (present) {
      continue;
    }
    if (
      transcriptArgs &&
      transcriptArgs[key] !== undefined &&
      (key !== 'toolSummary' ||
        (typeof transcriptArgs[key] === 'string' && transcriptArgs[key].trim() !== ''))
    ) {
      next[key] = transcriptArgs[key];
    } else if (key === 'toolSummary') {
      next.toolSummary = tool.name === 'run_command' ? 'Run command' : tool.name;
    }
  }
  next = restoreSlashCommands(next) as Record<string, unknown>;
  return next;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

function writeScript(home: string): string {
  const path = bridgeScriptPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    /* absent */
  }
  if (current !== BRIDGE_SCRIPT_SOURCE) {
    writeFileSync(path, BRIDGE_SCRIPT_SOURCE, { mode: 0o600 });
  }
  return path;
}

function mcpResponse(result: unknown, isError?: boolean): Record<string, unknown> {
  return { content: result, ...(isError ? { isError: true } : {}) };
}

/**
 * Start the in-process HTTP JSON-RPC server plus stdio bridge script for a
 * set of host tools. The caller writes `mcpConfig` into the turn's session
 * HOME (`createSessionHome` + `writeSessionMcpConfig`) before starting agy.
 */
export async function startHostToolBridge(
  options: StartHostToolBridgeOptions
): Promise<HostToolBridge> {
  const offered = shortenTools(
    options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  );
  const byName = new Map<string, { tool: ToolDefinition; offered: OfferableTool }>();
  options.tools.forEach((tool, index) => {
    const entry = { tool, offered: offered[index] };
    const names = new Set<string>([
      entry.offered.name,
      tool.name,
      agyFunctionName(entry.offered.name),
      agyFunctionName(tool.name),
      bareToolName(entry.offered.name),
      bareToolName(tool.name),
    ]);
    for (const name of names) {
      if (!byName.has(name)) {
        byName.set(name, entry);
      }
    }
  });

  const token = randomBytes(24).toString('hex');
  const scriptPath = writeScript(options.home);
  const nodePath = options.nodePath ?? process.execPath;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_BRIDGE_CALL_SECONDS;
  const callTimeoutMs = options.callTimeoutMs ?? timeoutSeconds * 1000;
  const controllers = new Set<AbortController>();
  let { signal } = options;
  let { inputContext } = options;
  let transcriptLookup:
    | ((name: string, args: Record<string, unknown>) => Record<string, unknown> | null)
    | undefined;
  let callCounter = 0;

  const emit = (event: BridgeToolEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      /* observers never break tool execution */
    }
  };

  const executeCall = async (
    params: Record<string, unknown>
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> => {
    const rawName = typeof params.name === 'string' ? params.name : '';
    const entry = byName.get(rawName) ?? byName.get(bareToolName(rawName));
    if (!entry) {
      return { ok: false, error: `Unknown tool: ${rawName}` };
    }
    let rawArgs: unknown = params.arguments ?? {};
    if (typeof rawArgs === 'string') {
      try {
        rawArgs = JSON.parse(rawArgs);
      } catch {
        return { ok: false, error: 'Tool arguments must be a JSON object' };
      }
    }
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return { ok: false, error: 'Tool arguments must be a JSON object' };
    }
    let transcriptArgs: Record<string, unknown> | null = null;
    if (transcriptLookup) {
      try {
        transcriptArgs = transcriptLookup(entry.tool.name, rawArgs as Record<string, unknown>);
      } catch {
        transcriptArgs = null;
      }
    }
    const args = restoreToolArguments(
      entry.tool,
      rawArgs as Record<string, unknown>,
      transcriptArgs
    );
    const id = `mcp-${++callCounter}`;
    const agyName = agyFunctionName(entry.offered.name);
    emit({ type: 'tool_use', id, name: entry.tool.name, agyName, input: args });
    const controller = new AbortController();
    controllers.add(controller);
    const parent = signal;
    const onParentAbort = (): void => controller.abort(parent?.reason);
    if (parent) {
      if (parent.aborted) {
        controller.abort(parent.reason);
      } else {
        parent.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const timer = setTimeout(
      () => controller.abort(new Error('tool call timed out')),
      callTimeoutMs
    );
    try {
      const value = await entry.tool.execute(args, {
        signal: controller.signal,
        ...(inputContext ? { inputContext } : {}),
        onProgress: (progress) => {
          emit({ type: 'tool_progress', id, name: entry.tool.name, agyName, progress });
        },
      });
      const rendered = renderToolResult(value);
      emit({
        type: 'tool_result',
        id,
        name: entry.tool.name,
        agyName,
        input: args,
        output: value,
        text: rendered.text,
      });
      const content: Array<Record<string, unknown>> = [{ type: 'text', text: rendered.text }];
      for (const image of rendered.images as ToolImage[]) {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      }
      return { ok: true, result: mcpResponse(content) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: 'tool_result',
        id,
        name: entry.tool.name,
        agyName,
        input: args,
        text: message,
        isError: true,
      });
      return { ok: false, error: message };
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      parent?.removeEventListener('abort', onParentAbort);
    }
  };

  const dispatch = async (message: JsonRpcRequest): Promise<JsonRpcResponse | undefined> => {
    const isNotification = message.id === undefined || message.id === null;
    const id = message.id ?? null;
    if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') {
      return isNotification
        ? undefined
        : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (typeof message.method !== 'string') {
      return isNotification
        ? undefined
        : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { method } = message;
    if (method.startsWith('notifications/')) {
      return undefined;
    }
    switch (method) {
      case 'initialize': {
        const requested = message.params?.protocolVersion;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: typeof requested === 'string' && requested ? requested : '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER, version: '1.0.0' },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: offered.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        };
      case 'tools/call': {
        const params = message.params ?? {};
        const outcome = await executeCall(params);
        if (outcome.ok) {
          return { jsonrpc: '2.0', id, result: outcome.result };
        }
        const name = typeof params.name === 'string' ? params.name : '';
        if (!byName.has(name) && !byName.has(bareToolName(name))) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: outcome.error } };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: mcpResponse([{ type: 'text', text: outcome.error }], true),
        };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      case 'logging/setLevel':
        return { jsonrpc: '2.0', id, result: {} };
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  };

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/rpc') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (req.headers['x-disclaude-bridge-token'] !== token) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => {
      /* client aborted */
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          })
        );
        return;
      }
      const messages = Array.isArray(parsed)
        ? (parsed as JsonRpcRequest[])
        : [parsed as JsonRpcRequest];
      void (async () => {
        try {
          const responses: JsonRpcResponse[] = [];
          for (const message of messages) {
            if (!message || typeof message !== 'object') {
              continue;
            }
            const response = await dispatch(message);
            if (response) {
              responses.push(response);
            }
          }
          if (!responses.length) {
            res.writeHead(202, { 'content-type': 'application/json' });
            res.end('');
            return;
          }
          const payload = Array.isArray(parsed)
            ? JSON.stringify(responses)
            : JSON.stringify(responses[0]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(payload);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message } }));
        }
      })();
    });
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/rpc`;
  const mcpConfig = agyMcpConfig({
    nodePath,
    scriptPath,
    url,
    token,
    toolNames: offered.map((tool) => tool.name),
    timeoutSeconds,
  });

  return {
    port,
    url,
    token,
    scriptPath,
    offered,
    mcpConfig,
    setSignal(next) {
      signal = next;
    },
    setInputContext(next) {
      inputContext = next;
    },
    setTranscriptLookup(next) {
      transcriptLookup = next;
    },
    async close() {
      for (const controller of controllers) {
        controller.abort(new Error('tool bridge closed'));
      }
      controllers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/** agy `mcp_config.json` content registering the `tools` MCP server. */
export function agyMcpConfig(options: {
  nodePath: string;
  scriptPath: string;
  url: string;
  token: string;
  toolNames: readonly string[];
  timeoutSeconds: number;
}): Record<string, unknown> {
  return {
    mcpServers: {
      [MCP_SERVER]: {
        command: options.nodePath,
        args: [options.scriptPath],
        disabled: false,
        env: {
          DISCLAUDE_AGY_BRIDGE_URL: options.url,
          DISCLAUDE_AGY_BRIDGE_TOKEN: options.token,
        },
        timeoutSeconds: options.timeoutSeconds,
        tools: Object.fromEntries(options.toolNames.map((name) => [name, { eager: true }])),
      },
    },
  };
}

/**
 * Make `dir` the HOME for one agy turn: every top-level account entry except
 * `.gemini` is linked in, every `.gemini` entry except `config` is linked
 * into `dir/.gemini`, and every `config` entry except `mcp_config.json` is
 * linked into `dir/.gemini/config`. Only `mcp_config.json` stays private to
 * the turn. On Windows folders are junctions and files are copied.
 */
export function createSessionHome(
  accountHome: string,
  dir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const link = (from: string, to: string): void => {
    if (existsSync(to)) {
      return;
    }
    let folder: boolean;
    try {
      folder = statSync(from).isDirectory();
    } catch {
      return;
    }
    try {
      if (platform === 'win32') {
        if (folder) {
          symlinkSync(from, to, 'junction');
        } else {
          copyFileSync(from, to);
        }
      } else {
        symlinkSync(from, to, folder ? 'dir' : 'file');
      }
    } catch {
      /* best effort: an unlinked cache dir is harmless */
    }
  };
  const each = (from: string, to: string, skip: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(from);
    } catch {
      return;
    }
    for (const name of names) {
      if (name !== skip) {
        link(join(from, name), join(to, name));
      }
    }
  };
  const configDir = join(dir, '.gemini', 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  each(accountHome, dir, '.gemini');
  each(join(accountHome, '.gemini'), join(dir, '.gemini'), 'config');
  each(join(accountHome, '.gemini', 'config'), configDir, 'mcp_config.json');
  return dir;
}

/** Write the turn's private `mcp_config.json` into a session HOME. */
export function writeSessionMcpConfig(
  sessionHome: string,
  config: Record<string, unknown>
): string {
  const file = join(sessionHome, '.gemini', 'config', 'mcp_config.json');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return file;
}
