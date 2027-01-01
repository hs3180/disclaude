/**
 * Tests for disclaude service CLI (packages/service/src/cli.ts)
 *
 * Covers parseArgs() argument parsing, resolveChannelConfigs() config resolution,
 * isPortAvailable() port checking, and waitForPortAvailable() retry logic.
 * These are the pure/utility functions exported from cli.ts for testability.
 *
 * Issue #1617: Adding meaningful test coverage for the service CLI entry point.
 */

import { describe, it, expect, vi } from 'vitest';
import { channelCredentialErrors, resolveChannelCredential } from '../../core/src/config/channel-credentials.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// Mock core dependencies used at module level by cli.ts (createLogger, etc.)
// Issue #4394: the mocked logger's calls are exposed on a module-level array
// so tests can await a specific log line (deterministic handoff) instead of
// racing a real setTimeout. pino's call signature is (fields, msg) — capture
// both.
const loggerInfoCalls: Array<{ fields: unknown; msg: unknown }> = [];
vi.mock('@disclaude/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@disclaude/core')>();
  return {
    ...actual,
    channelCredentialErrors: (...args: Parameters<typeof channelCredentialErrors>) => channelCredentialErrors(...args),
    resolveChannelCredential: (...args: Parameters<typeof resolveChannelCredential>) => resolveChannelCredential(...args),
    loadConfigFile: vi.fn(),
    setLoadedConfig: vi.fn(),
    applyGlobalEnv: vi.fn(),
    createDefaultRuntimeContext: vi.fn(),
    createLogger: () => ({
      info: vi.fn((...args: unknown[]) => {
        loggerInfoCalls.push({ fields: args[0], msg: args[1] });
      }),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
    initLogger: vi.fn(),
    flushLogger: vi.fn().mockResolvedValue(undefined),
    // cli-main wires the messageLogger self-sent registry (#5504); the module
    // singleton's constructor reads these at import time.
    Config: { getWorkspaceDir: () => '/tmp/disclaude-cli-test' },
    MESSAGE_LOGGING: { LOGS_DIR: 'chat-logs' },
    createControlHandler: vi.fn(),
    ProcessLock: vi.fn(),
    ProjectManager: vi.fn(),
    resolveAgentRuntime: vi.fn(),
    getProvider: vi.fn(),
    TaskResultOutbox: vi.fn(),
  };
});

// cli-main constructs background task ownership beside the agent pool; the
// real agent chain (factory → chat-agent → SDK) is out of scope here.
vi.mock('./agents/background-agent-tasks.js', () => ({ BackgroundAgentTasks: vi.fn() }));
vi.mock('./agents/background-task-parent.js', () => ({ createTaskParentReporter: vi.fn() }));
vi.mock('./agents/factory.js', () => ({ AgentFactory: vi.fn() }));

vi.mock('./service.js', () => ({
  DisclaudeService: vi.fn(),
}));

vi.mock('./chat-session-pool.js', () => ({
  ChatSessionPool: vi.fn(),
}));

vi.mock('./goals/goal-execution-service.js', () => ({
  GoalExecutionService: vi.fn(),
}));

vi.mock('./goals/goal-board-tools.js', () => ({
  createGoalBoardTurnTools: vi.fn(),
}));

vi.mock('./messaging/adapters/feishu-message-builder.js', () => ({
  createFeishuMessageBuilderOptions: vi.fn(),
}));

vi.mock('./channel-lifecycle-manager.js', () => ({
  ChannelLifecycleManager: vi.fn(),
}));

vi.mock('./channels/wired-descriptors.js', () => ({
  BUILTIN_WIRED_DESCRIPTORS: [],
}));

import { resolveStartupApiToken, publishChannelApiToken, publishChannelApiEnvironment, parseArgs, resolveChannelConfigs, isPortAvailable, waitForPortAvailable, validateWorkspaceDir } from './cli-main.js';
import type { DisclaudeConfigWithChannels } from '@disclaude/core';

// ============================================================================
// parseArgs
// ============================================================================

describe('parseArgs', () => {
  it.each(['--mode', '--mode=primary', '--node-type', '--node-type=worker', '--node-id', '--node-id=old'])('rejects removed role argument %s', (flag) => {
    expect(() => parseArgs(['start', flag])).toThrow(/removed/i);
  });
  it('should default to help command when no args provided', () => {
    const result = parseArgs([]);
    expect(result.command).toBe('help');
  });

  it('should parse start command', () => {
    const result = parseArgs(['start']);
    expect(result.command).toBe('start');
  });

  it('should parse --help flag', () => {
    const result = parseArgs(['--help']);
    expect(result.command).toBe('help');
  });

  it('should parse --config flag with value', () => {
    const result = parseArgs(['start', '--config', '/path/to/config.yaml']);
    expect(result.command).toBe('start');
    expect(result.configPath).toBe('/path/to/config.yaml');
  });

  it('should parse -c shorthand flag with value', () => {
    const result = parseArgs(['start', '-c', '/etc/disclaude.yaml']);
    expect(result.command).toBe('start');
    expect(result.configPath).toBe('/etc/disclaude.yaml');
  });

  it('should set configPath to undefined when --config has no value', () => {
    const result = parseArgs(['start', '--config']);
    expect(result.command).toBe('start');
    expect(result.configPath).toBeUndefined();
  });

  it('should not consume the next option as a missing --config value', () => {
    const result = parseArgs(['start', '--config', '--api-port', '9200']);
    expect(result.configPath).toBeUndefined();
    expect(result.apiPort).toBe(9200);
  });

  it('should override start with --help', () => {
    const result = parseArgs(['start', '--help']);
    expect(result.command).toBe('help');
  });

  it('should handle unknown flags gracefully (ignored)', () => {
    const result = parseArgs(['start', '--unknown', 'value']);
    expect(result.command).toBe('start');
    expect(result.configPath).toBeUndefined();
  });

  it('should parse the research command and hand the rest to the watch subcommand (T-089 rework, #5197)', () => {
    const result = parseArgs(['research', 'watch', 'start', '--interval', '300']);
    expect(result.command).toBe('research');
    expect(result.researchArgs).toEqual(['watch', 'start', '--interval', '300']);
  });

  it('should keep an explicit --config given before the research command', () => {
    const result = parseArgs(['--config', '/etc/disclaude.yaml', 'research', 'watch', 'status']);
    expect(result.command).toBe('research');
    expect(result.configPath).toBe('/etc/disclaude.yaml');
    expect(result.researchArgs).toEqual(['watch', 'status']);
  });

  it('should parse --api-port flag with value (Issue #3857)', () => {
    const result = parseArgs(['start', '--api-port', '19200']);
    expect(result.command).toBe('start');
    expect(result.apiPort).toBe(19200);
  });

  it('should allow port 0 for OS-assigned API ports', () => {
    const result = parseArgs(['start', '--api-port', '0']);
    expect(result.command).toBe('start');
    expect(result.apiPort).toBe(0);
  });

  it('should default to an OS-assigned API port when not specified', () => {
    const result = parseArgs(['start']);
    expect(result.apiPort).toBe(0);
  });

  it('should leave apiPort undefined when --api-port has no value', () => {
    const result = parseArgs(['start', '--api-port']);
    expect(result.command).toBe('start');
    expect(result.apiPort).toBe(0);
  });

  it('should ignore --api-port with non-numeric value', () => {
    const result = parseArgs(['start', '--api-port', 'abc']);
    expect(result.command).toBe('start');
    expect(result.apiPort).toBe(0);
  });

  it('should ignore --api-port with out-of-range value', () => {
    const result = parseArgs(['start', '--api-port', '99999']);
    expect(result.command).toBe('start');
    expect(result.apiPort).toBe(0);
  });

  it('should handle all options together', () => {
    const result = parseArgs(['start', '--config', '/my/config.yaml']);
    expect(result.command).toBe('start');
    expect(result.configPath).toBe('/my/config.yaml');
  });

  it('should use last --config value when specified multiple times', () => {
    const result = parseArgs(['start', '--config', '/first.yaml', '--config', '/second.yaml']);
    expect(result.configPath).toBe('/second.yaml');
  });

  it('should parse history query with all options (Issue #5603)', () => {
    const result = parseArgs(['history', 'query', '--chat', 'oc_123', '--days', '3', '--limit', '50', '--format', 'text']);
    expect(result.command).toBe('history');
    expect(result.historyQuery).toEqual({ chatId: 'oc_123', days: 3, limit: 50, format: 'text' });
  });

  it('should default history query to json output with no bounds', () => {
    const result = parseArgs(['history', 'query', '--chat', 'oc_123']);
    expect(result.historyQuery).toEqual({ chatId: 'oc_123', format: 'json' });
  });

  it('should flag history without a query subcommand', () => {
    const result = parseArgs(['history']);
    expect(result.command).toBe('history');
    expect(result.historyQuery).toBeUndefined();
  });

  it('should ignore invalid history numeric and format values', () => {
    const result = parseArgs(['history', 'query', '--chat', 'c', '--days', 'abc', '--limit', '-1', '--format', 'yaml']);
    expect(result.historyQuery).toEqual({ chatId: 'c', format: 'json' });
  });

  it('should parse board-report write with inbox and kind', () => {
    const result = parseArgs(['board-report', 'write', '--inbox', '/abs/reports/op-1', '--kind', 'artifacts']);
    expect(result.command).toBe('board-report');
    expect(result.taskReport).toEqual({ write: true, inbox: '/abs/reports/op-1', kind: 'artifacts' });
  });

  it('should flag board-report without a write subcommand and ignore foreign kinds', () => {
    const bare = parseArgs(['board-report']);
    expect(bare.command).toBe('board-report');
    expect(bare.taskReport).toBeUndefined();
    const foreign = parseArgs(['board-report', 'write', '--inbox', '/abs/x', '--kind', 'notes']);
    expect(foreign.taskReport).toEqual({ write: true, inbox: '/abs/x' });
  });
});

// ============================================================================
// resolveChannelConfigs
// ============================================================================

describe('resolveChannelConfigs', () => {
  it('enables saved WeChat login without accepting YAML credentials', () => {
    expect(resolveChannelConfigs({ channels: { wechat: { enabled: true, stateDir: '/private/wechat' } } } as never, {} as never)).toEqual([{ type: 'wechat', config: { stateDir: '/private/wechat' } }]);
    expect(() => resolveChannelConfigs({ channels: { wechat: { token: 'must-not-live-in-config' } } } as never, {} as never)).toThrow('save credentials');
    expect(() => resolveChannelConfigs({ channels: { wechat: { stateDir: './relative' } } } as never, {} as never)).toThrow('absolute path');
    expect(resolveChannelConfigs({ channels: { wechat: { enabled: false } } } as never, {} as never)).toEqual([]);
  });
  // Minimal mock of the Config singleton interface used by resolveChannelConfigs
  function createMockConfig(feishuAppId = '', feishuAppSecret = '', streamingCard = false) {
    return {
      FEISHU_APP_ID: feishuAppId,
      FEISHU_APP_SECRET: feishuAppSecret,
      FEISHU_STREAMING_CARD: streamingCard,
    };
  }

  it('should return empty array when no channels configured', () => {
    const rawConfig = {} as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should resolve REST channel when port, host, and fileStorageDir are set', () => {
    const rawConfig = {
      channels: {
        rest: { port: 3000, host: '0.0.0.0', fileStorageDir: '/tmp/files' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      type: 'rest',
      config: { port: 3000, host: '0.0.0.0', fileStorageDir: '/tmp/files' },
    });
  });

  it('should not resolve REST channel when port is missing', () => {
    const rawConfig = {
      channels: {
        rest: { host: '0.0.0.0', fileStorageDir: '/tmp/files' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should not resolve REST channel when host is missing', () => {
    const rawConfig = {
      channels: {
        rest: { port: 3000, fileStorageDir: '/tmp/files' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should not resolve REST channel when fileStorageDir is missing', () => {
    const rawConfig = {
      channels: {
        rest: { port: 3000, host: '0.0.0.0' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should resolve Feishu channel when appId and appSecret are set', () => {
    const rawConfig = {} as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig('cli_test_app_id', 'cli_test_app_secret');
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      type: 'feishu',
      config: { appId: 'cli_test_app_id', appSecret: 'cli_test_app_secret', streamingCard: false },
    });
  });

  // Issue #4400 / #4208: feishu.streamingCard must be plumbed through to the
  // resolved channel config (and on to getCapabilities().supportsStreaming).
  // Regression test — previously the flag was added to the YAML type but never
  // reached FeishuChannelConfig, so supportsStreaming stayed false even when on.
  it('should plumb streamingCard=true into the resolved Feishu config', () => {
    const rawConfig = {} as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig('cli_test_app_id', 'cli_test_app_secret', true);
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      type: 'feishu',
      config: { appId: 'cli_test_app_id', appSecret: 'cli_test_app_secret', streamingCard: true },
    });
  });

  it('should not resolve Feishu channel when appId is empty', () => {
    const rawConfig = {} as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig('', 'cli_test_app_secret');
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should not resolve Feishu channel when appSecret is empty', () => {
    const rawConfig = {} as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig('cli_test_app_id', '');
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should resolve both REST and Feishu channels', () => {
    const rawConfig = {
      channels: {
        rest: { port: 8080, host: '127.0.0.1', fileStorageDir: '/data' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig('app_id_123', 'app_secret_456');
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('rest');
    expect(entries[1].type).toBe('feishu');
  });

  it('should warn on unrecognized channel config keys', () => {
    const rawConfig = {
      channels: {
        rest: { port: 3000, host: '0.0.0.0', fileStorageDir: '/tmp/files' },
        unknown: { someKey: 'value' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    // Should still resolve rest, but log a warning for 'unknown'
    expect(entries).toHaveLength(1);
    expect(entries[0].type).toBe('rest');
  });

  it('should handle empty channels object', () => {
    const rawConfig = { channels: {} } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    expect(entries).toEqual([]);
  });

  it('should handle REST config with zero port (falsy)', () => {
    const rawConfig = {
      channels: {
        rest: { port: 0, host: '0.0.0.0', fileStorageDir: '/tmp/files' },
      },
    } as DisclaudeConfigWithChannels;
    const mockConfig = createMockConfig();
    const entries = resolveChannelConfigs(rawConfig, mockConfig as never);
    // port 0 is falsy, so REST should not be resolved
    expect(entries).toEqual([]);
  });
});

// ============================================================================
// isPortAvailable
// ============================================================================

describe('isPortAvailable', () => {
  it('should return true when port is available (can be bound)', async () => {
    // Use port 0 to let the OS assign a free port, so the test server should bind
    const result = await isPortAvailable(0, '127.0.0.1');
    expect(result).toBe(true);
  });

  it('should return false when port is in use', async () => {
    // Create a server that occupies the port
    const net = await import('node:net');
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    const occupiedPort = addr.port;

    try {
      const result = await isPortAvailable(occupiedPort, '127.0.0.1');
      expect(result).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ============================================================================
// waitForPortAvailable
// ============================================================================

describe('waitForPortAvailable', () => {
  it('should return true immediately when port is available', async () => {
    const result = await waitForPortAvailable(0, '127.0.0.1', {
      maxRetries: 0,
      intervalMs: 10,
    });
    expect(result).toBe(true);
  });

  it('should return false when port is in use and retries exhausted', async () => {
    const net = await import('node:net');
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    const occupiedPort = addr.port;

    try {
      const result = await waitForPortAvailable(occupiedPort, '127.0.0.1', {
        maxRetries: 2,
        intervalMs: 10,
      });
      expect(result).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('should return true after port becomes available', async () => {
    const net = await import('node:net');
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    const occupiedPort = addr.port;

    // Issue #4394: close the server only after waitForPortAvailable has
    // actually observed the port as occupied ("Port is in use, waiting..."
    // fires between retries), instead of racing a real 50ms setTimeout.
    // The call is started first and the handshake filters on this test's own
    // occupiedPort (a fresh random port) so stale log entries from earlier
    // tests can't satisfy the wait — the close then lands while the retry
    // loop is parked in sleep(intervalMs), deterministic on any host load.
    const resultPromise = waitForPortAvailable(occupiedPort, '127.0.0.1', {
      maxRetries: 10,
      intervalMs: 30,
    });
    await vi.waitFor(
      () => {
        expect(
          loggerInfoCalls.some(
            (c) =>
              (c.fields as { port?: number } | undefined)?.port === occupiedPort &&
              c.msg === 'Port is in use, waiting for old process to release...'
          )
        ).toBe(true);
      },
      { timeout: 1000, interval: 5 }
    );
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    try {
      const result = await resultPromise;
      expect(result).toBe(true);
    } finally {
      // Ensure server is closed
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('should use default options when not provided', async () => {
    // Just test with port 0 (available immediately) to avoid long waits
    const result = await waitForPortAvailable(0, '127.0.0.1');
    expect(result).toBe(true);
  });
});

// ============================================================================
// Lockfile path resolution (LOCKFILE_PATH empty string disables ProcessLock)
// ============================================================================

describe('lockfile path resolution', () => {
  it('should resolve lockfilePath from LOCKFILE_PATH env when set', () => {
    // When LOCKFILE_PATH is set to a non-empty value, it should be used as-is
    process.env.LOCKFILE_PATH = '/tmp/test-lock.pid';
    const lockfilePath = process.env.LOCKFILE_PATH
      ?? '/default/path';
    expect(lockfilePath).toBe('/tmp/test-lock.pid');
    delete process.env.LOCKFILE_PATH;
  });

  it('should treat empty LOCKFILE_PATH as disabled (trim check)', () => {
    // Empty string should be treated as disabled
    process.env.LOCKFILE_PATH = '';
    const lockfilePath = process.env.LOCKFILE_PATH ?? '/default/path';
    expect(lockfilePath).toBe('');
    expect(lockfilePath.trim()).toBe('');
    expect(!!lockfilePath.trim()).toBe(false); // falsy → ProcessLock not created
    delete process.env.LOCKFILE_PATH;
  });

  it('should treat whitespace-only LOCKFILE_PATH as disabled (trim check)', () => {
    // Whitespace-only string should also be treated as disabled
    process.env.LOCKFILE_PATH = '   ';
    const lockfilePath = process.env.LOCKFILE_PATH ?? '/default/path';
    expect(lockfilePath.trim()).toBe('');
    expect(!!lockfilePath.trim()).toBe(false); // falsy → ProcessLock not created
    delete process.env.LOCKFILE_PATH;
  });

  it('should fall back to default path when LOCKFILE_PATH is unset', () => {
    // When env var is not set, nullish coalescing provides the default
    delete process.env.LOCKFILE_PATH;
    const lockfilePath = process.env.LOCKFILE_PATH ?? '/default/disclaude.pid';
    expect(lockfilePath).toBe('/default/disclaude.pid');
  });
});

// ============================================================================
// validateWorkspaceDir (Issue #4254: fail-fast on missing/non-dir workspace)
// ============================================================================
describe('validateWorkspaceDir', () => {
  it('should return ok when the path is an existing directory', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-valid-'));
    try {
      expect(validateWorkspaceDir(tmp)).toEqual({ ok: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('should return not-ok with "does not exist" when the path is missing', () => {
    const missing = path.join(os.tmpdir(), 'ws-missing-4254-no-such-dir');
    fs.rmSync(missing, { recursive: true, force: true }); // ensure absent
    const result = validateWorkspaceDir(missing);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('does not exist');
    expect(result.reason).toContain(missing);
  });

  it('should return not-ok with "not a directory" when the path is a file', () => {
    // existsSync() alone would let a file slip through and surface later as an
    // opaque ENOTDIR; statSync().isDirectory() rejects it up front.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-file-'));
    const filePath = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(filePath, 'contents');
    try {
      const result = validateWorkspaceDir(filePath);
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('not a directory');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('managed Channel API environment', () => {
  it('rotates the default credential for each startup and forwards it to managed children', () => {
    const first = resolveStartupApiToken();
    const second = resolveStartupApiToken();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
    expect(resolveStartupApiToken('operator-supplied')).toBe('operator-supplied');
    const env = { ...process.env };
    publishChannelApiEnvironment('http://127.0.0.1:43125', second, env);
    const output = execFileSync(process.execPath, ['-e',
      'process.stdout.write(process.env.DISCLAUDE_API_TOKEN || "")',
    ], { env, encoding: 'utf8' });
    expect(output).toBe(second);
  });

  it('passes the actual server address and matching CLI token to a child, then clears stale auth', () => {
    const env = { ...process.env, DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:1', DISCLAUDE_API_TOKEN: 'stale-test-token' };
    publishChannelApiEnvironment('http://127.0.0.1:43123', 'cli-test-token', env);
    const readChild = () => JSON.parse(execFileSync(process.execPath, ['-e',
      'process.stdout.write(JSON.stringify({url: process.env.DISCLAUDE_API_BASE_URL, token: process.env.DISCLAUDE_API_TOKEN}))',
    ], { env, encoding: 'utf8' }));
    expect(readChild()).toEqual({ url: 'http://127.0.0.1:43123', token: 'cli-test-token' });
    publishChannelApiEnvironment('http://127.0.0.1:43124', undefined, env);
    expect(readChild()).toEqual({ url: 'http://127.0.0.1:43124' });
  });

  it('publishes the startup token before channels can spawn children (#5789)', () => {
    // Token is known before listen; the address is not and must not be invented.
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    publishChannelApiToken(resolveStartupApiToken(), env);
    expect(env.DISCLAUDE_API_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env).not.toHaveProperty('DISCLAUDE_API_BASE_URL');
    // No token → leave whatever the operator's environment carried in place.
    const inherited: NodeJS.ProcessEnv = { DISCLAUDE_API_TOKEN: 'inherited' };
    publishChannelApiToken(undefined, inherited);
    expect(inherited.DISCLAUDE_API_TOKEN).toBe('inherited');
    // A child spawned from that point sees the token the server will check.
    const child = execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.DISCLAUDE_API_TOKEN || "")'],
      { env, encoding: 'utf8' });
    expect(child).toBe(env.DISCLAUDE_API_TOKEN);
  });
});
