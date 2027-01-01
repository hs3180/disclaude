import { describe, it, expect, vi, afterEach } from 'vitest';
import { devNull } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { browserAgentEnv, browserRuntimeRoot, resolveBrowserRuntimePath } from './browser-env.js';
import { buildSdkEnv } from './sdk.js';
afterEach(() => vi.unstubAllEnvs());
describe('coordinated browser environment', () => {
  it('removes direct browser discovery and ignores a user-supplied socket', () => {
    vi.stubEnv('BU_CDP_URL', 'http://inherited.invalid:9223');
    const source = buildSdkEnv('test', undefined, {
      DISCLAUDE_CONFIG_PATH: '/tmp/disclaude-browser-env-test.yaml',
      DISCLAUDE_BROWSER_RUNTIME: '/tmp/user-configured.sock',
      BU_CDP_WS: 'ws://configured.invalid',
      CHROMIUM_CDP_PORT: '9223',
      DISCLAUDE_CHROMIUM_BINARY: '/private/chromium',
      BH_RUNTIME_DIR: '/private/worker',
      NORMAL_SETTING: 'preserved',
    });
    const env = browserAgentEnv(source);
    expect(env.DISCLAUDE_BROWSER_RUNTIME).toBe(resolveBrowserRuntimePath(source));
    expect(env.DISCLAUDE_BROWSER_RUNTIME).not.toBe('/tmp/user-configured.sock');
    expect(env.DISCLAUDE_CONFIG_PATH).toBe(resolve(source.DISCLAUDE_CONFIG_PATH!));
    for (const key of [
      'BU_CDP_URL',
      'BU_CDP_WS',
      'CHROMIUM_CDP_PORT',
      'DISCLAUDE_CHROMIUM_BINARY',
    ]) {
      expect(env).not.toHaveProperty(key);
    }
    expect(env.NORMAL_SETTING).toBe('preserved');
    expect(env.BH_RUNTIME_DIR).toBe(devNull);
    expect(env.BH_TMP_DIR).toBe(devNull);
    expect(env.BH_REQUIRE_EXISTING_DAEMON).toBe('1');
    expect(process.env.BU_CDP_URL).toBe('http://inherited.invalid:9223');
    expect(browserAgentEnv({ ...env, BU_CDP_URL: 'http://late-merge.invalid' })).not.toHaveProperty(
      'BU_CDP_URL'
    );
  });
  it('derives a private absolute manifest path even without a socket setting', () => {
    const env = browserAgentEnv({ DISCLAUDE_CONFIG_PATH: '/tmp/disclaude-browser-env-relative.yaml' });
    expect(env.DISCLAUDE_BROWSER_RUNTIME).toBe(resolveBrowserRuntimePath({
      DISCLAUDE_CONFIG_PATH: '/tmp/disclaude-browser-env-relative.yaml',
    }));
    expect(env.DISCLAUDE_BROWSER_RUNTIME?.startsWith('/')).toBe(true);
  });
  it('injects the internal path and blocks direct browser discovery without user socket config', () => {
    const source = { BU_CDP_WS: 'ws://worker-private', PATH: '/bin' };
    const env = browserAgentEnv(source);
    expect(env).not.toBe(source);
    expect(env.DISCLAUDE_BROWSER_RUNTIME).toBe(resolveBrowserRuntimePath(source));
    expect(env).not.toHaveProperty('BU_CDP_WS');
    expect(env.BH_RUNTIME_DIR).toBe(devNull);
  });
  it('keeps the service-pinned endpoint when provider env overrides runtime directories', () => {
    vi.stubEnv('DISCLAUDE_BROWSER_RUNTIME', '/tmp/service-owned-runtime.json');
    const env = browserAgentEnv({
      DISCLAUDE_CONFIG_PATH: '/agent/config.yaml',
      DISCLAUDE_BROWSER_RUNTIME: '/tmp/user-configured.sock',
      HOME: '/agent-home',
      XDG_RUNTIME_DIR: '/agent-runtime',
      PATH: '/usr/bin',
    });
    expect(env.DISCLAUDE_BROWSER_RUNTIME).toBe('/tmp/service-owned-runtime.json');
  });
});

describe('runtime manifest root off /tmp on macOS (#5805 request 3)', () => {
  it('falls back to a stable private directory on darwin and keeps other platforms on /tmp', () => {
    const env = { HOME: '/home/tester', DISCLAUDE_CONFIG_PATH: '/home/tester/.disclaude/disclaude.config.yaml' };
    const stable = join('/home/tester', '.local', 'share', 'disclaude', 'run');
    expect(browserRuntimeRoot(env, 'darwin')).toBe(stable);
    expect(browserRuntimeRoot(env, 'linux')).toBe('/tmp');
    expect(browserRuntimeRoot({ HOME: '/home/tester' }, 'darwin')).toBe(stable); // default config path
    expect(browserRuntimeRoot({ ...env, XDG_RUNTIME_DIR: '/run/user/501' }, 'darwin')).toBe('/run/user/501');
    expect(browserRuntimeRoot({ ...env, XDG_RUNTIME_DIR: '/run/user/501' }, 'linux')).toBe('/run/user/501');
    // A relative XDG_RUNTIME_DIR is never trusted as a root.
    expect(browserRuntimeRoot({ ...env, XDG_RUNTIME_DIR: 'relative' }, 'darwin')).toBe(stable);
    const id = createHash('sha256').update(`${process.getuid?.() ?? 'user'}\0${env.DISCLAUDE_CONFIG_PATH}`).digest('hex').slice(0, 16);
    expect(resolveBrowserRuntimePath(env, 'darwin')).toBe(join(stable, `dcb-${id}`, 'runtime.json'));
    expect(resolveBrowserRuntimePath(env, 'linux')).toBe(join('/tmp', `dcb-${id}`, 'runtime.json'));
    // The same configuration keeps its identity across the root move.
    expect(resolveBrowserRuntimePath(env, 'darwin').split('/').pop()).toBe('runtime.json');
  });
});

it('prepends the automatically resolved launcher after a task overrides PATH', () => {
  const source = {
    DISCLAUDE_CONFIG_PATH: './disclaude-browser-path-test.yaml',
    DISCLAUDE_BROWSER_RUNTIME: '/tmp/user-configured.sock',
    DISCLAUDE_BROWSER_BIN: '/owned/bin',
    PATH: '/upstream/bin:/tmp/bin:/usr/bin',
    BU_CDP_URL: 'http://stale.invalid',
  };
  const env = browserAgentEnv(source);
  expect(env.PATH).toBe(`${join(dirname(resolveBrowserRuntimePath(source)), 'bin')}:/upstream/bin:/usr/bin`);
  expect(env.DISCLAUDE_CONFIG_PATH).toBe(resolve(source.DISCLAUDE_CONFIG_PATH!));
  expect(resolveBrowserRuntimePath(env)).toBe(resolveBrowserRuntimePath(source));
  expect(env.DISCLAUDE_BROWSER_RUNTIME).toBe(resolveBrowserRuntimePath(source));
  expect(env).not.toHaveProperty('BU_CDP_URL');
});

describe('channel API credential at the spawn boundary (#5789)', () => {
  it("mirrors the service's current address and token onto options frozen before the publish", () => {
    vi.stubEnv('DISCLAUDE_API_BASE_URL', undefined);
    vi.stubEnv('DISCLAUDE_API_TOKEN', undefined);
    // Options for the first turn after a restart: the HTTP API has not bound yet.
    const frozen = buildSdkEnv('test', undefined, { PATH: '/usr/bin' });
    expect(frozen).not.toHaveProperty('DISCLAUDE_API_BASE_URL');
    expect(frozen).not.toHaveProperty('DISCLAUDE_API_TOKEN');
    // The server binds and publishes; the child process is spawned afterwards.
    vi.stubEnv('DISCLAUDE_API_BASE_URL', 'http://127.0.0.1:43125');
    vi.stubEnv('DISCLAUDE_API_TOKEN', 'current-token');
    const env = browserAgentEnv(frozen);
    expect(env.DISCLAUDE_API_BASE_URL).toBe('http://127.0.0.1:43125');
    expect(env.DISCLAUDE_API_TOKEN).toBe('current-token');
  });

  it('replaces a stale credential from a previous service instance and clears it when none is published', () => {
    vi.stubEnv('DISCLAUDE_API_BASE_URL', 'http://127.0.0.1:43126');
    vi.stubEnv('DISCLAUDE_API_TOKEN', 'restarted-token');
    const env = browserAgentEnv({
      PATH: '/usr/bin', DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:1', DISCLAUDE_API_TOKEN: 'stale',
    });
    expect(env.DISCLAUDE_API_BASE_URL).toBe('http://127.0.0.1:43126');
    expect(env.DISCLAUDE_API_TOKEN).toBe('restarted-token');
    vi.stubEnv('DISCLAUDE_API_BASE_URL', undefined);
    vi.stubEnv('DISCLAUDE_API_TOKEN', undefined);
    const cleared = browserAgentEnv(env);
    expect(cleared).not.toHaveProperty('DISCLAUDE_API_BASE_URL');
    expect(cleared).not.toHaveProperty('DISCLAUDE_API_TOKEN');
  });
});
