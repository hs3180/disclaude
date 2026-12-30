/**
 * agy harness tests (Issue #5807, stage 1): release manifest/sha512
 * verification, tar extraction, isolated HOME/token env, `agy models` and
 * `agy usage` probes, `agy acp --login` driving, and the CLI install/login/
 * doctor flows (with injected manifest/fetch/login/runner seams).
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGY_MANIFEST_BASE,
  AGY_MIN_VERSION,
  agyChildEnv,
  agyIsolatedHome,
  agyManagedBinary,
  agyManagedDir,
  agyPlatform,
  agyTokenPath,
  agyVersionAtLeast,
  compareAgyVersions,
  ensureAgyHome,
  extractTarMember,
  fetchAgyManifest,
  findAgyBinary,
  hasAgyLogin,
  installAgyRelease,
  parseAgyManifest,
  parseAgyModelsOutput,
  parseAgyVersionOutput,
  parseUsageWindows,
  probeAgyModels,
  probeAgyUsage,
  readAgyVersionFile,
  runAgyLogin,
  type AgyManifest,
  type FetchLike,
} from './agy.js';
import { runHarnessCli } from './cli.js';
import { doctorHarness } from './doctor.js';
import type { ProcessRunner, RunnerResult } from './types.js';

const dirs: string[] = [];
function tempDir(prefix = 'disclaude-agy-harness-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, 'utf8');
  header.write('0000755\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of header) {
    sum += byte;
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function makeTarGz(members: Array<{ name: string; data: string | Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const member of members) {
    const data = Buffer.isBuffer(member.data) ? member.data : Buffer.from(member.data);
    parts.push(tarHeader(member.name, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) {
      parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function sha512(buffer: Buffer): string {
  return createHash('sha512').update(buffer).digest('hex');
}

const FAKE_BINARY_TEXT = '#!/bin/sh\necho "agy 1.5.22"\n';

function releaseFixture(overrides: Partial<AgyManifest> = {}): {
  archive: Buffer;
  manifest: AgyManifest;
  fetchImpl: FetchLike;
  fetched: string[];
} {
  const archive = makeTarGz([{ name: 'antigravity', data: FAKE_BINARY_TEXT }]);
  const manifest: AgyManifest = {
    version: '1.5.22',
    url: 'https://example.invalid/agy-linux.tar.gz',
    sha512: sha512(archive),
    platform: 'linux_amd64',
    ...overrides,
  };
  const fetched: string[] = [];
  const fetchImpl: FetchLike = (url) => {
    fetched.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(manifest),
      arrayBuffer: () => {
        const bytes = new Uint8Array(archive);
        return Promise.resolve(bytes.buffer.slice(0) as ArrayBuffer);
      },
    });
  };
  return { archive, manifest, fetchImpl, fetched };
}

const FAKE_LOGIN = String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'acp' && args[1] === '--login') {
  if (process.env.FAKE_LOGIN_MODE === 'no-login') {
    process.stderr.write('unexpected argument "acp"\n');
    process.exit(2);
  }
  if (process.env.FAKE_LOGIN_MODE === 'silent') {
    setInterval(() => {}, 1000);
  } else {
    process.stdout.write('Open this link: https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n');
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const code = buf.slice(0, nl).trim();
      if (process.env.FAKE_LOGIN_MODE === 'hang-finish') {
        setInterval(() => {}, 1000);
        return;
      }
      if (code === 'good-code') {
        process.stdout.write('Signed in\n');
        process.exit(0);
      }
      process.stdout.write('Error: invalid_grant\n');
      process.exit(1);
    });
  }
  return;
}
if (args[0] === '--version') {
  process.stdout.write('agy 1.5.22\n');
  process.exit(0);
}
process.exit(3);
`;

function installFakeLoginBinary(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const binary = agyManagedBinary(dir);
  writeFileSync(binary, FAKE_LOGIN, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return binary;
}

describe('agy versions, manifest and paths', () => {
  it('compares versions, parses output and maps platform keys', () => {
    expect(compareAgyVersions('1.5.22', '1.5.22')).toBe(0);
    expect(compareAgyVersions('1.5.22', '1.5.9')).toBeGreaterThan(0);
    expect(compareAgyVersions('1.5.20', AGY_MIN_VERSION)).toBeGreaterThan(0);
    expect(compareAgyVersions('v1.5.19', '1.5.19')).toBe(0);
    expect(agyVersionAtLeast('1.5.18', '1.5.19')).toBe(false);
    expect(parseAgyVersionOutput('antigravity 1.5.22 (build)')).toBe('1.5.22');
    expect(parseAgyVersionOutput('agy v1.5.20')).toBe('1.5.20');
    expect(parseAgyVersionOutput('no version here')).toBeUndefined();
    expect(agyPlatform('linux', 'x64')).toBe('linux_amd64');
    expect(agyPlatform('darwin', 'arm64')).toBe('darwin_arm64');
    expect(agyPlatform('win32', 'x64')).toBe('windows_amd64');
    expect(agyPlatform('freebsd', 'x64')).toBeNull();
    expect(agyPlatform('linux', 'mips')).toBeNull();
  });

  it('validates release manifests and fetches them via the configured base', async () => {
    const good = {
      version: '1.5.22',
      url: 'https://example.invalid/a.tgz',
      sha512: 'a'.repeat(128),
    };
    expect(parseAgyManifest(good, 'linux_amd64')).toEqual({ ...good, platform: 'linux_amd64' });
    expect(() => parseAgyManifest({ ...good, url: 'ftp://x' }, 'linux_amd64')).toThrow(/isn't one/);
    expect(() => parseAgyManifest({ ...good, sha512: 'abc' }, 'linux_amd64')).toThrow(/isn't one/);
    expect(() => parseAgyManifest({ ...good, version: '1.5.18' }, 'linux_amd64')).toThrow(
      /older than the supported minimum/
    );
    expect(() => parseAgyManifest({ ...good, version: '' }, 'linux_amd64')).toThrow(
      /no usable version/
    );

    const fetched: string[] = [];
    const manifest = await fetchAgyManifest(
      { DISCLAUDE_AGY_MANIFEST_BASE: 'https://mirror.invalid/manifests/' },
      {
        platform: 'linux_amd64',
        fetchImpl: (url) => {
          fetched.push(url);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(good),
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          });
        },
      }
    );
    expect(fetched).toEqual(['https://mirror.invalid/manifests/linux_amd64.json']);
    expect(manifest.version).toBe('1.5.22');
    await expect(
      fetchAgyManifest(
        {},
        {
          platform: 'linux_amd64',
          fetchImpl: () =>
            Promise.resolve({
              ok: false,
              status: 503,
              json: () => Promise.resolve(null),
              arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
            }),
        }
      )
    ).rejects.toThrow(/answered 503/);
    await expect(
      fetchAgyManifest(
        {},
        {
          platform: 'linux_amd64',
          fetchImpl: () => Promise.reject(new Error('offline')),
        }
      )
    ).rejects.toThrow(/couldn't reach/);
    // The default base is Google's manifest root.
    expect(AGY_MANIFEST_BASE).toContain('run.app/manifests/');
  });

  it('resolves managed dir/home, binary lookup and isolated child env', () => {
    const root = tempDir();
    const env = { HOME: join(root, 'user'), PATH: '/nonexistent' };
    expect(agyManagedDir(env)).toBe(
      join(root, 'user', '.local', 'share', 'disclaude', 'harness', 'agy')
    );
    expect(agyIsolatedHome(env)).toBe(
      join(root, 'user', '.local', 'state', 'disclaude', 'agy', 'home')
    );
    expect(agyManagedDir({ ...env, DISCLAUDE_AGY_INSTALL_DIR: join(root, 'custom-install') })).toBe(
      join(root, 'custom-install')
    );
    expect(agyIsolatedHome({ ...env, DISCLAUDE_AGY_HOME: join(root, 'custom-home') })).toBe(
      join(root, 'custom-home')
    );
    expect(agyIsolatedHome({ ...env, XDG_STATE_HOME: join(root, 'state') })).toBe(
      join(root, 'state', 'disclaude', 'agy', 'home')
    );

    expect(findAgyBinary(env)).toBeUndefined();
    const managedDir = join(root, 'install');
    const managed = installFakeLoginBinary(managedDir);
    expect(findAgyBinary({ ...env, DISCLAUDE_AGY_INSTALL_DIR: managedDir })).toBe(managed);
    expect(findAgyBinary(env, managed)).toBe(managed);
    expect(findAgyBinary(env, join(root, 'missing'))).toBeUndefined();
    // Explicit PATH lookup also works.
    const pathDir = join(root, 'bin');
    mkdirSync(pathDir);
    const onPath = join(pathDir, 'agy');
    writeFileSync(onPath, FAKE_LOGIN, { mode: 0o755 });
    expect(findAgyBinary({ HOME: join(root, 'user'), PATH: pathDir })).toBe(onPath);

    const home = join(root, 'agy-home');
    expect(hasAgyLogin(home)).toBe(false);
    ensureAgyHome(home);
    expect(existsSync(join(home, '.gemini', 'antigravity-cli'))).toBe(true);
    const token = agyTokenPath(home);
    writeFileSync(token, 'secret-token-value');
    expect(hasAgyLogin(home)).toBe(true);

    const child = agyChildEnv(
      {
        HOME: join(root, 'user'),
        PATH: '/usr/bin',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 2',
        DISCLAUDE_API_TOKEN: 'tok',
      },
      home
    );
    expect(child).toMatchObject({
      HOME: home,
      USERPROFILE: home,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      TERM: 'xterm-256color',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
    });
    expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child.DISCLAUDE_API_TOKEN).toBeUndefined();
  });
});

describe('agy install: tar extraction, sha512, atomic replace', () => {
  it('extracts the agy member from a tar.gz', () => {
    const archive = makeTarGz([
      { name: 'README', data: 'hello' },
      { name: 'bin/antigravity', data: 'binary-bytes' },
    ]);
    expect(extractTarMember(archive).toString('utf8')).toBe('binary-bytes');
    expect(extractTarMember(archive, 'README').toString('utf8')).toBe('hello');
    expect(() => extractTarMember(archive, 'missing')).toThrow(/no missing member/);
    expect(() => extractTarMember(Buffer.from('not gzip'))).toThrow();
  });

  it('verifies sha512, installs atomically and records the version', async () => {
    const root = tempDir();
    const dir = join(root, 'managed');
    const binPath = agyManagedBinary(dir);
    const { manifest, fetchImpl, fetched } = releaseFixture();
    const verified: Array<{ binary: string; args: string[] }> = [];
    const result = await installAgyRelease({
      manifest,
      binPath,
      fetchImpl,
      verifyRun: (binary, args) => {
        verified.push({ binary, args });
        expect(existsSync(binary)).toBe(true);
        return Promise.resolve({ code: 0, stdout: 'agy 1.5.22', stderr: '' });
      },
    });
    expect(result).toEqual({ version: '1.5.22', path: binPath });
    expect(fetched).toEqual([manifest.url]);
    expect(readFileSync(binPath, 'utf8')).toBe(FAKE_BINARY_TEXT);
    expect(readAgyVersionFile(binPath)).toBe('1.5.22');
    expect(verified).toHaveLength(1);
    expect(verified[0].args).toEqual(['--version']);
    // Staged/download leftovers are cleaned.
    expect(
      readdirSync(dir).filter((name) => name.startsWith('.download-') || name.startsWith('.agy-'))
    ).toEqual([]);
  });

  it('refuses a checksum mismatch and leaves an existing copy untouched', async () => {
    const root = tempDir();
    const dir = join(root, 'managed');
    const binPath = agyManagedBinary(dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(binPath, 'old-version');
    const { manifest, fetchImpl } = releaseFixture({ sha512: 'b'.repeat(128) });
    await expect(
      installAgyRelease({
        manifest,
        binPath,
        fetchImpl,
        verifyRun: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      })
    ).rejects.toThrow(/checksum/);
    expect(readFileSync(binPath, 'utf8')).toBe('old-version');
    expect(
      readdirSync(dir).filter((name) => name.startsWith('.download-') || name.startsWith('.agy-'))
    ).toEqual([]);
  });

  it('fails cleanly when the downloaded binary does not run', async () => {
    const root = tempDir();
    const dir = join(root, 'managed');
    const binPath = agyManagedBinary(dir);
    const { manifest, fetchImpl } = releaseFixture();
    await expect(
      installAgyRelease({
        manifest,
        binPath,
        fetchImpl,
        verifyRun: () => Promise.resolve({ code: 1, stdout: '', stderr: 'Exec format error' }),
      })
    ).rejects.toThrow(/doesn't run here.*Exec format error/);
    expect(existsSync(binPath)).toBe(false);
    expect(existsSync(`${binPath}.version`)).toBe(false);
    expect(
      readdirSync(dir).filter((name) => name.startsWith('.download-') || name.startsWith('.agy-'))
    ).toEqual([]);
  });
});

describe('agy probes', () => {
  it('parses `agy models` output in line and JSON forms', () => {
    expect(parseAgyModelsOutput('gemini-3-pro\n  gemini-3-flash (current)\n• claude-4')).toEqual([
      'gemini-3-pro',
      'gemini-3-flash',
      'claude-4',
    ]);
    expect(parseAgyModelsOutput('["a","b"]')).toEqual(['a', 'b']);
    expect(parseAgyModelsOutput('{"models":[{"id":"m1"},{"name":"m2"}]}')).toEqual(['m1', 'm2']);
    expect(parseAgyModelsOutput('  ')).toEqual([]);
  });

  it('probes models/usage through the runner and flattens usage windows', async () => {
    const models = await probeAgyModels(
      { run: () => Promise.resolve({ code: 0, stdout: 'gemini-3-pro\n', stderr: '' }) },
      '/bin/agy',
      { HOME: '/x' }
    );
    expect(models).toMatchObject({ ok: true, models: ['gemini-3-pro'] });
    const failed = await probeAgyModels(
      { run: () => Promise.resolve({ code: 2, stdout: '', stderr: 'not signed in' }) },
      '/bin/agy',
      { HOME: '/x' }
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('not signed in');

    const usageReport = {
      groups: [
        {
          model: 'gemini-3-pro',
          windows: [{ name: '5h', used: 10, limit: 100, resetsAt: '2026-12-31T00:00:00Z' }],
        },
        { label: 'weekly', usedPercent: 42, resetAt: '2027-01-01T00:00:00Z' },
      ],
    };
    const usage = await probeAgyUsage(
      { run: () => Promise.resolve({ code: 0, stdout: JSON.stringify(usageReport), stderr: '' }) },
      '/bin/agy',
      { HOME: '/x' }
    );
    expect(usage.ok).toBe(true);
    expect(usage.windows).toEqual([
      { name: '5h', used: 10, limit: 100, resetsAt: '2026-12-31T00:00:00Z' },
      { name: 'weekly', used: 42, limit: undefined, resetsAt: '2027-01-01T00:00:00Z' },
    ]);
    expect(parseUsageWindows({})).toEqual([]);
    const badJson = await probeAgyUsage(
      { run: () => Promise.resolve({ code: 0, stdout: 'not json', stderr: '' }) },
      '/bin/agy',
      { HOME: '/x' }
    );
    expect(badJson).toMatchObject({ ok: false, windows: [] });
  });
});

describe('agy login (`agy acp --login`)', () => {
  it('prints the sign-in link, feeds the code over stdin and succeeds on exit 0', async () => {
    const root = tempDir();
    const binary = installFakeLoginBinary(join(root, 'install'));
    const home = join(root, 'home');
    const urls: string[] = [];
    const codes: string[] = [];
    const result = await runAgyLogin(binary, home, {
      env: { HOME: join(root, 'user'), PATH: process.env.PATH },
      onUrl: (url) => urls.push(url),
      askCode: (url) => {
        codes.push(url);
        return Promise.resolve('good-code');
      },
      startTimeoutMs: 5_000,
      finishTimeoutMs: 5_000,
    });
    expect(result).toEqual({ ok: true });
    expect(urls).toEqual(['https://accounts.google.com/o/oauth2/auth?client_id=x&state=y']);
    expect(codes).toEqual(urls);
    expect(existsSync(join(home, '.gemini', 'antigravity-cli'))).toBe(true);
  });

  it('keeps waiting for the code once the link is out, past startTimeoutMs', async () => {
    // A human signing in with Google takes longer than the start timeout; the
    // start timer only guards "no link yet" and must not cut the wait short.
    const root = tempDir();
    const binary = installFakeLoginBinary(join(root, 'install'));
    const result = await runAgyLogin(binary, join(root, 'home'), {
      env: { HOME: join(root, 'user'), PATH: process.env.PATH },
      askCode: () => new Promise((resolve) => setTimeout(() => resolve('good-code'), 1_500)),
      startTimeoutMs: 1_000,
      finishTimeoutMs: 5_000,
    });
    expect(result).toEqual({ ok: true });
  });

  it('reports invalid_grant, missing codes, old agy and timeouts', async () => {
    const root = tempDir();
    const binary = installFakeLoginBinary(join(root, 'install'));
    const base = { HOME: join(root, 'user'), PATH: process.env.PATH };
    const badCode = await runAgyLogin(binary, join(root, 'h1'), {
      env: base,
      askCode: () => Promise.resolve('bad-code'),
      startTimeoutMs: 5_000,
      finishTimeoutMs: 5_000,
    });
    expect(badCode.ok).toBe(false);
    if (!badCode.ok) {
      expect(badCode.error).toContain('Google turned the code away');
      expect(badCode.error).toContain('invalid_grant');
    }

    const emptyCode = await runAgyLogin(binary, join(root, 'h2'), {
      env: base,
      askCode: () => Promise.resolve(undefined),
      startTimeoutMs: 5_000,
      finishTimeoutMs: 5_000,
    });
    expect(emptyCode).toMatchObject({
      ok: false,
      error: expect.stringContaining('paste the code'),
    });

    const noLogin = await runAgyLogin(binary, join(root, 'h3'), {
      env: { ...base, FAKE_LOGIN_MODE: 'no-login' },
      askCode: () => Promise.resolve('good-code'),
      startTimeoutMs: 5_000,
      finishTimeoutMs: 5_000,
    });
    expect(noLogin.ok).toBe(false);
    if (!noLogin.ok) {
      expect(noLogin.error).toContain('no `agy acp --login`');
    }

    const silent = await runAgyLogin(binary, join(root, 'h4'), {
      env: { ...base, FAKE_LOGIN_MODE: 'silent' },
      askCode: () => Promise.resolve('good-code'),
      startTimeoutMs: 150,
      finishTimeoutMs: 5_000,
    });
    expect(silent).toMatchObject({
      ok: false,
      error: expect.stringContaining("didn't print a sign-in link"),
    });

    const hang = await runAgyLogin(binary, join(root, 'h5'), {
      env: { ...base, FAKE_LOGIN_MODE: 'hang-finish' },
      askCode: () => Promise.resolve('good-code'),
      startTimeoutMs: 5_000,
      finishTimeoutMs: 200,
    });
    expect(hang).toMatchObject({
      ok: false,
      error: expect.stringContaining("didn't finish the sign-in"),
    });

    const spawnFail = await runAgyLogin(binary, join(root, 'h6'), {
      env: base,
      askCode: () => Promise.resolve('good-code'),
      spawnImpl: (() => {
        throw new Error('no spawn');
      }) as never,
    });
    expect(spawnFail).toMatchObject({ ok: false, error: expect.stringContaining('no spawn') });
  });
});

const runnerOk: ProcessRunner = {
  run(_command, args): Promise<RunnerResult> {
    if (args[0] === '--version') {
      return Promise.resolve({ code: 0, stdout: 'antigravity 1.5.22\n', stderr: '' });
    }
    if (args[0] === 'models') {
      return Promise.resolve({ code: 0, stdout: 'gemini-3-pro\ngemini-3-flash\n', stderr: '' });
    }
    if (args[0] === 'usage') {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          windows: [{ name: '5h', used: 10, limit: 100, resetsAt: '2026-12-31T00:00:00Z' }],
        }),
        stderr: '',
      });
    }
    return Promise.resolve({ code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` });
  },
};

describe('harness CLI agy flows', () => {
  it('install agy downloads once, verifies and skips on the next run', async () => {
    const root = tempDir();
    const installDir = join(root, 'managed');
    const env = {
      HOME: join(root, 'user'),
      PATH: process.env.PATH,
      DISCLAUDE_AGY_INSTALL_DIR: installDir,
      DISCLAUDE_AGY_HOME: join(root, 'agy-home'),
    };
    const { manifest, fetchImpl, fetched } = releaseFixture();
    const lines: string[] = [];
    const code = await runHarnessCli(['install', 'agy', '--yes'], {
      installRoot: root,
      env,
      runner: runnerOk,
      write: (line) => lines.push(line),
      agyManifest: manifest,
      fetchImpl,
    });
    expect(code).toBe(0);
    const payload = JSON.parse(lines[0]) as {
      ok: boolean;
      data: { status: string; plan: { harness: string; action: string; notes: string[] } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.status).toBe('installed');
    expect(payload.data.plan).toMatchObject({ harness: 'agy', action: 'install' });
    expect(payload.data.plan.notes.join('\n')).toContain('sha512 verified');
    expect(payload.data.plan.notes.join('\n')).toContain('disclaude harness login agy');
    expect(fetched).toEqual([manifest.url]);
    const binPath = agyManagedBinary(installDir);
    expect(existsSync(binPath)).toBe(true);
    expect(readAgyVersionFile(binPath)).toBe('1.5.22');

    const second: string[] = [];
    const code2 = await runHarnessCli(['install', 'agy', '--yes'], {
      installRoot: root,
      env,
      runner: runnerOk,
      write: (line) => second.push(line),
      agyManifest: manifest,
      fetchImpl,
    });
    expect(code2).toBe(0);
    const payload2 = JSON.parse(second[0]) as {
      data: { status: string; plan: { action: string } };
    };
    expect(payload2.data).toMatchObject({ status: 'skipped', plan: { action: 'skip' } });
    expect(fetched).toHaveLength(1);
  });

  it('login agy links, accepts the code and verifies via `agy models`', async () => {
    const root = tempDir();
    const installDir = join(root, 'managed');
    installFakeLoginBinary(installDir);
    const home = join(root, 'agy-home');
    const env = {
      HOME: join(root, 'user'),
      PATH: process.env.PATH,
      DISCLAUDE_AGY_INSTALL_DIR: installDir,
      DISCLAUDE_AGY_HOME: home,
    };
    const lines: string[] = [];
    const urls: string[] = [];
    const code = await runHarnessCli(['login', 'agy'], {
      installRoot: root,
      env,
      runner: runnerOk,
      write: (line) => lines.push(line),
      agyLogin: {
        onUrl: (url) => urls.push(url),
        askCode: () => Promise.resolve('good-code'),
        startTimeoutMs: 5_000,
        finishTimeoutMs: 5_000,
      },
    });
    expect(code).toBe(0);
    const payload = JSON.parse(lines[0]) as {
      ok: boolean;
      data: { harness: string; home: string; verifiedBy: string; models: string[] };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data).toMatchObject({
      harness: 'agy',
      home,
      verifiedBy: 'agy models',
      models: ['gemini-3-pro', 'gemini-3-flash'],
    });
    expect(urls[0]).toContain('accounts.google.com');

    // Verification failure surfaces as a login failure.
    const failingRunner: ProcessRunner = {
      run: () => Promise.resolve({ code: 1, stdout: '', stderr: 'models unavailable' }),
    };
    const lines2: string[] = [];
    const code2 = await runHarnessCli(['login', 'agy'], {
      installRoot: root,
      env: { ...env, DISCLAUDE_AGY_HOME: join(root, 'agy-home-2') },
      runner: failingRunner,
      write: (line) => lines2.push(line),
      agyLogin: {
        onUrl: () => {},
        askCode: () => Promise.resolve('good-code'),
        startTimeoutMs: 5_000,
        finishTimeoutMs: 5_000,
      },
    });
    expect(code2).toBe(1);
    const payload2 = JSON.parse(lines2[0]) as { ok: boolean; error?: { message: string } };
    expect(payload2.ok).toBe(false);
    expect(payload2.error?.message).toContain('agy models');
  });

  it('doctor agy reports binary/version/login/models/usage and failures', async () => {
    const root = tempDir();
    const installDir = join(root, 'managed');
    const home = join(root, 'agy-home');
    installFakeLoginBinary(installDir);
    writeFileSync(`${agyManagedBinary(installDir)}.version`, '1.5.22\n');
    ensureAgyHome(home);
    writeFileSync(agyTokenPath(home), 'placeholder');
    const env = {
      HOME: join(root, 'user'),
      PATH: '/nonexistent',
      DISCLAUDE_AGY_INSTALL_DIR: installDir,
      DISCLAUDE_AGY_HOME: home,
    };
    const lines: string[] = [];
    const code = await runHarnessCli(['doctor', 'agy'], {
      installRoot: root,
      env,
      runner: runnerOk,
      write: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const payload = JSON.parse(lines[0]) as {
      ok: boolean;
      data: {
        harnesses: Array<{
          harness: string;
          ok: boolean;
          checks: Array<{ name: string; status: string; detail: string }>;
        }>;
      };
    };
    expect(payload.ok).toBe(true);
    const [report] = payload.data.harnesses;
    expect(report.harness).toBe('agy');
    expect(report.ok).toBe(true);
    const byName = Object.fromEntries(report.checks.map((check) => [check.name, check]));
    expect(byName['agy-binary'].status).toBe('pass');
    expect(byName['agy-binary'].detail).toContain('managed copy: yes');
    expect(byName['agy-version'].status).toBe('pass');
    expect(byName['agy-version'].detail).toContain('1.5.22');
    expect(byName.login.status).toBe('pass');
    expect(byName.login.detail).toContain('contents never read');
    expect(byName.models.status).toBe('pass');
    expect(byName.models.detail).toContain('gemini-3-pro');
    expect(byName.usage.status).toBe('pass');
    expect(byName.usage.detail).toContain('5h used 10/100');
    expect(byName.usage.detail).toContain('resets 2026-12-31T00:00:00Z');
    expect(byName.auth.status).toBe('info');

    // Missing binary + login.
    const emptyEnv = {
      HOME: join(root, 'nobody'),
      PATH: '/nonexistent',
      DISCLAUDE_AGY_INSTALL_DIR: join(root, 'empty-install'),
      DISCLAUDE_AGY_HOME: join(root, 'empty-home'),
    };
    const missing = await doctorHarness('agy', {
      runner: runnerOk,
      env: emptyEnv,
      coreDir: root,
      installRoot: root,
    });
    expect(missing.ok).toBe(false);
    const missingChecks = Object.fromEntries(missing.checks.map((check) => [check.name, check]));
    expect(missingChecks['agy-binary'].status).toBe('fail');
    expect(missingChecks.login.status).toBe('fail');
    expect(missing.checks.some((check) => check.name === 'models')).toBe(false);

    // Old agy version fails the version check.
    const oldRunner: ProcessRunner = {
      run: (_command, args) => {
        if (args[0] === '--version') {
          return Promise.resolve({ code: 0, stdout: 'agy 1.5.18', stderr: '' });
        }
        return runnerOk.run(_command, args);
      },
    };
    const old = await doctorHarness('agy', {
      runner: oldRunner,
      env,
      coreDir: root,
      installRoot: root,
    });
    expect(old.ok).toBe(false);
    const versionCheck = old.checks.find((check) => check.name === 'agy-version');
    expect(versionCheck?.status).toBe('fail');
    expect(versionCheck?.detail).toContain('older than the supported minimum');
    expect(versionCheck?.detail).toContain(AGY_MIN_VERSION);

    // Usage probe failures are only warnings.
    const usageWarnRunner: ProcessRunner = {
      run: (command, args) => {
        if (args[0] === 'usage') {
          return Promise.resolve({ code: 1, stdout: '', stderr: 'usage timeout' });
        }
        return runnerOk.run(command, args);
      },
    };
    const warned = await doctorHarness('agy', {
      runner: usageWarnRunner,
      env,
      coreDir: root,
      installRoot: root,
    });
    expect(warned.ok).toBe(true);
    const usageCheck = warned.checks.find((check) => check.name === 'usage');
    expect(usageCheck?.status).toBe('warn');
    expect(usageCheck?.detail).toContain('usage timeout');
  });
});
