/**
 * MCP tool naming for agy (Issue #5807, stage 3).
 *
 * agy exposes each MCP tool to the model as `mcp_<server>_<name>` and caps a
 * function name at 64 characters. The bridge server is named `tools`, leaving
 * 54 characters for a tool's own name; longer names get a stable short form
 * (start + sha256 prefix + end) and map back to the client's own name. This
 * mirrors the Magpie agy-tui convention so conversations stay portable.
 */

import { createHash } from 'node:crypto';

export const MCP_SERVER = 'tools';
export const LEGACY_MCP_SERVERS = ['magpie'];
export const FUNCTION_NAME_MAX = 64;
export const NAME_ROOM = FUNCTION_NAME_MAX - `mcp_${MCP_SERVER}_`.length;

const SERVER_PREFIX = new RegExp(
  `^mcp_(?:${[MCP_SERVER, ...LEGACY_MCP_SERVERS]
    .map((server) => server.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'))
    .join('|')})_`
);

/** The tool's own name, without agy's MCP server prefix. */
export function bareToolName(name: string): string {
  return String(name ?? '').replace(SERVER_PREFIX, '');
}

/** Function name agy exposes for a tool of the `tools` MCP server. */
export function agyFunctionName(name: string): string {
  return `mcp_${MCP_SERVER}_${name}`;
}

/** Name within `room` characters; long names keep their start, a hash, and their end. */
export function shortToolName(name: string, room = NAME_ROOM, taken = new Set<string>()): string {
  if (name.length <= room) {
    return name;
  }
  const hash = createHash('sha256').update(name).digest('hex');
  for (let n = 8; n <= 32; n += 4) {
    const left = room - n - 2;
    const head = Math.floor(left / 3);
    const short = `${name.slice(0, head)}_${hash.slice(0, n)}_${name.slice(name.length - (left - head))}`;
    if (!taken.has(short)) {
      return short;
    }
  }
  throw new Error(`no short name for the tool ${name}`);
}

export interface OfferableTool {
  name: string;
  description: string;
  inputSchema: unknown;
  /** Original client name when `name` is a shortened form. */
  client?: string;
}

/** Shorten any tool whose name exceeds the room, never colliding with other tools. */
export function shortenTools(
  tools: Array<{ name: string; description: string; inputSchema: unknown }>,
  room = NAME_ROOM
): OfferableTool[] {
  const taken = new Set(tools.map((tool) => tool.name).filter((name) => name.length <= room));
  return tools.map((tool) => {
    if (tool.name.length <= room) {
      return tool;
    }
    const name = shortToolName(tool.name, room, taken);
    taken.add(name);
    return { ...tool, name, client: tool.name };
  });
}

export function clientNote(name: string): string {
  return `The conversation calls this tool ${name}.`;
}

/** Add the original-name note to a renamed tool's description, once. */
export function notedTool(tool: OfferableTool): OfferableTool {
  if (!tool.client) {
    return tool;
  }
  const note = clientNote(tool.client);
  const description = typeof tool.description === 'string' ? tool.description : '';
  return description.startsWith(note)
    ? tool
    : { ...tool, description: description ? `${note} ${description}` : note };
}

/** Map short names back to client names. */
export function clientNames(tools: OfferableTool[]): Map<string, string> {
  return new Map(
    tools.filter((tool) => tool.client).map((tool) => [tool.name, tool.client as string])
  );
}
