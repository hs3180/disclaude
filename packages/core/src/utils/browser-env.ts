import { createHash } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { devNull, homedir } from 'node:os';
import { withoutChannelCredentials } from '../config/channel-credentials.js';

/**
 * Root of the private runtime manifest (runtime.json, bin/browser-use,
 * service.lock). macOS launchd sets no XDG_RUNTIME_DIR, so /tmp was the only
 * fallback there and tmp cleaners removed the launcher and manifest while the
 * service kept running (#5805 request 3). On darwin without an XDG root the
 * manifest moves to a stable per-user directory; it is created private (0700)
 * by the service. Nothing migrates the former /tmp location: it is never
 * written again, a manifest left there fails the existing stale-owner
 * diagnosis (owner pid no longer running → restart), and the tmp cleaner
 * reclaims it. The per-browser identity directory (Unix sockets) stays under
 * /tmp for the path-length limit. Other platforms are unchanged.
 */
export function browserRuntimeRoot(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) { return env.XDG_RUNTIME_DIR; }
  if (platform === 'darwin') { return join(env.HOME || homedir(), '.local', 'share', 'disclaude', 'run'); }
  return '/tmp';
}

/** Private service manifest, not a user-configurable IPC endpoint. */
export function resolveBrowserRuntimePath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const config = env.DISCLAUDE_CONFIG_PATH
    ? resolve(env.DISCLAUDE_CONFIG_PATH)
    : join(env.HOME || homedir(), '.disclaude', 'disclaude.config.yaml');
  const uid = process.getuid?.() ?? env.USER ?? 'user';
  const id = createHash('sha256').update(`${uid}\0${config}`).digest('hex').slice(0, 16);
  return join(browserRuntimeRoot(env, platform), `dcb-${id}`, 'runtime.json');
}

/** Variables the channel CLI reads to reach and authenticate against this service. */
export const CHANNEL_API_ENV_KEYS = ['DISCLAUDE_API_BASE_URL', 'DISCLAUDE_API_TOKEN'] as const;

/**
 * Issue #5789: agent children are spawned once per attempt and outlive the
 * startup that built their environment. A session's SDK options are rebuilt
 * every turn, but the HTTP API publishes its bound address and token only
 * after listen, so a child spawned from options built before that publish
 * (first inbound after a restart, remounted sessions) keeps an empty or stale
 * credential for its whole lifetime and every `channel` call 401s. Mirror the
 * service's *current* values onto the child environment at the final spawn
 * boundary instead of trusting the snapshot; nothing here inspects other
 * processes, so it also holds under the workspace-write sandbox.
 */
export function withCurrentChannelApiEnvironment(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  for (const key of CHANNEL_API_ENV_KEYS) {
    const value = source[key];
    if (value) {
      target[key] = value;
    } else {
      delete target[key];
    }
  }
  return target;
}

/** Apply after provider/task env merges. Cooperative routing, not a sandbox. */
export function browserAgentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const runtime = process.env.DISCLAUDE_BROWSER_RUNTIME || resolveBrowserRuntimePath(env);
  const previous = env.DISCLAUDE_BROWSER_RUNTIME;
  const previousBin = previous && isAbsolute(previous) ? join(dirname(previous), 'bin') : undefined;
  const bin = join(dirname(runtime), 'bin');
  const result = withCurrentChannelApiEnvironment(withoutChannelCredentials(env));
  if (env.DISCLAUDE_CONFIG_PATH) { result.DISCLAUDE_CONFIG_PATH = resolve(env.DISCLAUDE_CONFIG_PATH); }
  for (const key of Object.keys(result)) {
    if (key.startsWith('BU_CDP_') || key.startsWith('CHROMIUM_CDP_') ||
        key.startsWith('DISCLAUDE_CHROMIUM_') || key.startsWith('DISCLAUDE_BROWSER_') ||
        key.startsWith('BH_') || ['BU_AUTOSPAWN', 'BU_NAME'].includes(key)) {
      delete result[key];
    }
  }
  result.DISCLAUDE_BROWSER_RUNTIME = runtime;
  // Reject accidentally selecting an absolute upstream CLI outside the wrapper.
  // The wrapper replaces these guards with its browser-scoped upstream session.
  result.BH_RUNTIME_DIR = devNull;
  result.BH_TMP_DIR = devNull;
  result.BH_REQUIRE_EXISTING_DAEMON = '1';
  result.PATH = [bin, ...(env.PATH ?? '').split(delimiter)
    .filter(p => p && p !== bin && p !== previousBin)].join(delimiter);
  return result;
}
