/**
 * Antigravity CLI (`agy`) harness support for `disclaude harness`
 * (Issue #5807, stage 1).
 *
 * agy is distributed by Google through an official release manifest rather
 * than npm: the manifest names the version, tarball URL and expected sha512.
 * This module owns the non-npm install primitives (manifest fetch, sha512
 * verification, tar extraction and atomic replacement), the isolated per-account
 * HOME layout (file-backed token storage), the `agy acp --login` sign-in flow,
 * and the `agy models` / `agy usage --output-format json` probes.
 *
 * Secrets contract: nothing here reads or logs token contents. Login only
 * checks that the token file exists; the OAuth code travels over stdin to the
 * `agy` child and never enters logs or argv.
 */

import { spawn as spawnChildProcess, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { findOnPath } from './detect.js';
import { sanitizeChildEnv, type ProcessRunner, type RunnerResult } from './types.js';

/** Oldest agy the backend accepts (conversation flag needs 1.5.20, usage 1.5.22). */
export const AGY_MIN_VERSION = '1.5.19';
/** `agy --conversation` landed in 1.5.20. */
export const AGY_CONVERSATION_MIN_VERSION = '1.5.20';
/** `agy usage --output-format json` landed in 1.5.22. */
export const AGY_USAGE_MIN_VERSION = '1.5.22';
/** Repo pin surfaced when no manifest is available (validated minimum). */
export const AGY_PINNED_VERSION = '1.5.22';

/** Official Antigravity release manifest root (platform joined as `<platform>.json`). */
export const AGY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';

/** The manual installer command Google documents, surfaced in hints. */
export const AGY_MANUAL_INSTALL =
  process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export interface AgyManifest {
  version: string;
  url: string;
  sha512: string;
  platform: string;
}

/** Compare dotted numeric versions (`1.5.22` vs `1.5.9`). Non-numeric suffix ignored. */
export function compareAgyVersions(a: string, b: string): number {
  const parse = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0));
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length, 3);
  for (let index = 0; index < length; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

export function agyVersionAtLeast(version: string, minimum: string): boolean {
  return compareAgyVersions(version, minimum) >= 0;
}

/** Extract the first `x.y.z` version token from command output. */
export function parseAgyVersionOutput(text: string): string | undefined {
  const match = /(?:^|[^\w.])v?(\d+\.\d+\.\d+)(?:$|[^\w.])/.exec(text);
  return match?.[1];
}

/** Installer platform key for this host, or null when Antigravity has no build. */
export function agyPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (!cpu) {
    return null;
  }
  if (platform === 'linux') {
    return `linux_${cpu}`;
  }
  if (platform === 'darwin') {
    return `darwin_${cpu}`;
  }
  if (platform === 'win32') {
    return `windows_${cpu}`;
  }
  return null;
}

/** Validate a release manifest payload; throws an actionable error otherwise. */
export function parseAgyManifest(raw: unknown, platform: string): AgyManifest {
  const manifest = raw as { version?: unknown; url?: unknown; sha512?: unknown } | null;
  if (
    !manifest ||
    typeof manifest.url !== 'string' ||
    !/^https?:\/\//.test(manifest.url) ||
    !/^[0-9a-f]{128}$/i.test(String(manifest.sha512 ?? ''))
  ) {
    throw new Error("Antigravity's release manifest isn't one (missing url or sha512)");
  }
  const version = String(manifest.version ?? '').trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(
      `Antigravity's release manifest names no usable version: ${version || '(empty)'}`
    );
  }
  if (!agyVersionAtLeast(version, AGY_MIN_VERSION)) {
    throw new Error(
      `Antigravity's release manifest serves agy ${version}, older than the supported minimum ${AGY_MIN_VERSION}`
    );
  }
  return { version, url: manifest.url, sha512: String(manifest.sha512).toLowerCase(), platform };
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Read the official manifest for a platform. */
export async function fetchAgyManifest(
  env: Record<string, string | undefined>,
  options: { platform?: string; fetchImpl?: FetchLike; signal?: AbortSignal } = {}
): Promise<AgyManifest> {
  const platform = options.platform ?? agyPlatform();
  if (!platform) {
    throw new Error(`Antigravity CLI has no build for ${process.platform} ${process.arch}`);
  }
  const base = (env.DISCLAUDE_AGY_MANIFEST_BASE || AGY_MANIFEST_BASE).replace(/\/?$/, '/');
  const url = `${base}${platform}.json`;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  let response;
  try {
    response = await fetchImpl(url, options.signal ? { signal: options.signal } : undefined);
  } catch (error) {
    throw new Error(
      `couldn't reach Antigravity's release server: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!response.ok) {
    throw new Error(`Antigravity's release server answered ${response.status} for ${platform}`);
  }
  const parsed = await response.json().catch(() => null);
  return parseAgyManifest(parsed, platform);
}

/** Directory holding the harness-managed agy copy (never the repo's bin/). */
export function agyManagedDir(env: Record<string, string | undefined>): string {
  const configured = env.DISCLAUDE_AGY_INSTALL_DIR?.trim();
  if (configured) {
    return resolve(configured);
  }
  const dataHome =
    env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'share');
  return join(dataHome, 'disclaude', 'harness', 'agy');
}

export function agyManagedBinary(dir: string): string {
  return join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
}

/** Version recorded beside a managed/inspected binary (`<bin>.version`), or ''. */
export function readAgyVersionFile(binaryPath: string): string {
  try {
    return readFileSync(`${binaryPath}.version`, 'utf8').trim();
  } catch {
    return '';
  }
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve an explicit agy binary, then the managed copy, then PATH. */
export function findAgyBinary(
  env: Record<string, string | undefined>,
  explicit?: string
): string | undefined {
  if (explicit?.trim()) {
    const name = explicit.trim();
    if (name.includes('/') || name.includes('\\')) {
      return isExecutable(name) ? name : undefined;
    }
    return findOnPath(name, env);
  }
  const managed = agyManagedBinary(agyManagedDir(env));
  if (isExecutable(managed)) {
    return managed;
  }
  return findOnPath('agy', env) ?? findOnPath('antigravity', env);
}

/** Default isolated per-account HOME for agy (file token storage). */
export function agyIsolatedHome(env: Record<string, string | undefined>): string {
  const configured = env.DISCLAUDE_AGY_HOME?.trim();
  if (configured) {
    return resolve(configured);
  }
  const stateHome =
    env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'state');
  return join(stateHome, 'disclaude', 'agy', 'home');
}

/** Path of agy's file-backed OAuth token inside an isolated HOME. */
export function agyTokenPath(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

/** Create the isolated HOME skeleton (private permissions); idempotent. */
export function ensureAgyHome(home: string): void {
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
}

/**
 * Environment for every agy child: isolated HOME with file-backed token
 * storage, a synthetic SSH_CONNECTION (agy only writes a token file for
 * ssh/headless sessions), auto-update disabled so disclaude's own verified
 * copy is the one that runs, and credential-shaped host variables stripped.
 */
export function agyChildEnv(
  baseEnv: Record<string, string | undefined>,
  home: string
): Record<string, string | undefined> {
  const env = sanitizeChildEnv(baseEnv);
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
    TERM: 'xterm-256color',
  };
}

/** True when a token file exists (existence only; contents are never read). */
export function hasAgyLogin(home: string): boolean {
  return existsSync(agyTokenPath(home));
}

/** Parse a tar.gz article and return the bytes of the named member. */
export function extractTarMember(gzipped: Uint8Array, memberName = 'antigravity'): Buffer {
  const tar = gunzipSync(gzipped);
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("the agy download isn't a tar archive");
    }
    const typeFlag = header.at(156);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error('the agy download is cut short');
    }
    if (typeFlag === 0x4c) {
      // GNU longname ('L'): the payload names the next header's member.
      longName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, '');
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    const name = longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    longName = undefined;
    const isFile = typeFlag === 0 || typeFlag === 0x30 || typeFlag === undefined;
    if (isFile && (name === memberName || basename(name) === memberName)) {
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`the agy download has no ${memberName} member in it`);
}

export interface InstallAgyReleaseOptions {
  manifest: AgyManifest;
  binPath: string;
  fetchImpl?: FetchLike;
  /** Optional verification hook run against the staged binary (`--version`). */
  verifyRun?: (binary: string, args: string[]) => Promise<RunnerResult>;
  /** Manifest member name; defaults to `antigravity`. */
  memberName?: string;
}

/**
 * Download, sha512-verify, extract and atomically install one agy release.
 * Nothing replaces `binPath` until every check passed.
 */
export async function installAgyRelease(
  options: InstallAgyReleaseOptions
): Promise<{ version: string; path: string }> {
  const { manifest, binPath } = options;
  const directory = dirname(binPath);
  mkdirSync(directory, { recursive: true });
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const tag = createHash('sha256').update(manifest.url).digest('hex').slice(0, 12);
  const payload = join(directory, `.download-${tag}`);
  const staged = join(directory, `.agy-${tag}-${process.pid}`);
  let installed = false;
  try {
    let response;
    try {
      response = await fetchImpl(manifest.url);
    } catch (error) {
      throw new Error(
        `couldn't download agy: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!response.ok) {
      throw new Error(`downloading agy failed: ${response.status}`);
    }
    const archive = Buffer.from(await response.arrayBuffer());
    const digest = createHash('sha512').update(archive).digest('hex');
    if (digest !== manifest.sha512) {
      throw new Error(
        "the agy download doesn't match the checksum Antigravity's manifest gives; nothing was installed"
      );
    }
    writeFileSync(payload, archive, { mode: 0o600 });
    const binary = extractTarMember(archive, options.memberName);
    if (binary.length === 0) {
      throw new Error('the agy download has an empty agy binary');
    }
    writeFileSync(staged, binary, { mode: 0o700 });
    chmodSync(staged, 0o755);
    const verify = options.verifyRun ?? defaultVerifyRun;
    const check = await verify(staged, ['--version']);
    if (check.code !== 0) {
      const detail = (check.stderr || check.stdout).trim().split('\n').pop() ?? '';
      throw new Error(`the downloaded agy doesn't run here (${detail || `exit ${check.code}`})`);
    }
    renameSync(staged, binPath);
    installed = true;
    writeFileSync(`${binPath}.version`, `${manifest.version}\n`, { mode: 0o600 });
    return { version: manifest.version, path: binPath };
  } finally {
    for (const file of installed ? [payload, staged] : [payload, staged]) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

function defaultVerifyRun(binary: string, args: string[]): Promise<RunnerResult> {
  return new Promise((resolvePromise) => {
    const child = spawnChildProcess(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => resolvePromise({ code: 1, stdout, stderr: error.message }));
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

export interface AgyModelsProbe {
  ok: boolean;
  models: string[];
  raw: string;
  error?: string;
}

/** Run `agy models` and parse its model list (tolerant of line/JSON formats). */
export async function probeAgyModels(
  runner: ProcessRunner,
  agy: string,
  env: Record<string, string | undefined>,
  options: { timeoutMs?: number } = {}
): Promise<AgyModelsProbe> {
  let result: RunnerResult;
  try {
    result = await runner.run(agy, ['models'], {
      timeoutMs: options.timeoutMs ?? 30_000,
      env,
    });
  } catch (error) {
    return {
      ok: false,
      models: [],
      raw: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      models: [],
      raw: result.stdout,
      error:
        (result.stderr || result.stdout).trim().slice(-400) ||
        `agy models exited with ${result.code}`,
    };
  }
  return { ok: true, models: parseAgyModelsOutput(result.stdout), raw: result.stdout };
}

/** Parse `agy models` output: JSON list/object, else one model per line. */
export function parseAgyModelsOutput(stdout: string): string[] {
  const text = stdout.trim();
  if (!text) {
    return [];
  }
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      const names = list
        .map((entry) =>
          typeof entry === 'string'
            ? entry
            : entry && typeof entry === 'object'
              ? String(
                  (entry as { id?: unknown; name?: unknown; model?: unknown }).id ??
                    (entry as { name?: unknown }).name ??
                    (entry as { model?: unknown }).model ??
                    ''
                )
              : ''
        )
        .map((name) => name.trim())
        .filter(Boolean);
      if (names.length > 0) {
        return [...new Set(names)];
      }
    } catch {
      /* fall through to line parsing */
    }
  }
  const models: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[*•\-]\s*/, '')
      .replace(/\s*\(current\)$/i, '');
    if (!line || /^(usage|available models|models)\b/i.test(line)) {
      continue;
    }
    const [token = ''] = line.split(/\s+/);
    if (/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(token)) {
      models.push(token);
    }
  }
  return [...new Set(models)];
}

export interface AgyUsageProbe {
  ok: boolean;
  /** Parsed report as agy returned it (bounded summary on failure). */
  report?: unknown;
  /** Flattened quota windows when the report carries them. */
  windows: Array<{ name: string; used?: number; limit?: number; resetsAt?: string }>;
  raw: string;
  error?: string;
}

/** Run `agy usage --output-format json` with a 20 s timeout and parse it. */
export async function probeAgyUsage(
  runner: ProcessRunner,
  agy: string,
  env: Record<string, string | undefined>,
  options: { timeoutMs?: number } = {}
): Promise<AgyUsageProbe> {
  let result: RunnerResult;
  try {
    result = await runner.run(agy, ['usage', '--output-format', 'json'], {
      timeoutMs: options.timeoutMs ?? 20_000,
      env,
    });
  } catch (error) {
    return {
      ok: false,
      windows: [],
      raw: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      windows: [],
      raw: result.stdout,
      error:
        (result.stderr || result.stdout).trim().slice(-400) ||
        `agy usage exited with ${result.code}`,
    };
  }
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    return { ok: true, report: parsed, windows: parseUsageWindows(parsed), raw: result.stdout };
  } catch {
    return { ok: false, windows: [], raw: result.stdout, error: 'agy usage did not return JSON' };
  }
}

/** Flatten quota windows from the usage report shapes agy versions emit. */
export function parseUsageWindows(
  report: unknown
): Array<{ name: string; used?: number; limit?: number; resetsAt?: string }> {
  const root = report && typeof report === 'object' ? (report as Record<string, unknown>) : {};
  const lists: unknown[] = [];
  for (const key of ['windows', 'quotas', 'groups']) {
    if (Array.isArray(root[key])) {
      lists.push(...(root[key] as unknown[]));
    }
  }
  const windows: Array<{ name: string; used?: number; limit?: number; resetsAt?: string }> = [];
  const visit = (entry: unknown, prefix = ''): void => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const record = entry as Record<string, unknown>;
    const label = String(
      record.name ?? record.label ?? record.title ?? record.model ?? prefix ?? 'window'
    );
    if (Array.isArray(record.windows)) {
      for (const child of record.windows) {
        visit(child, label);
      }
      return;
    }
    const used =
      typeof record.used === 'number'
        ? record.used
        : typeof record.usedPercent === 'number'
          ? record.usedPercent
          : undefined;
    const limit = typeof record.limit === 'number' ? record.limit : undefined;
    const resetsAt =
      typeof record.resetsAt === 'string'
        ? record.resetsAt
        : typeof record.resetAt === 'string'
          ? record.resetAt
          : undefined;
    if (used !== undefined || limit !== undefined || resetsAt !== undefined) {
      windows.push({ name: label || prefix || 'window', used, limit, resetsAt });
    }
  };
  for (const entry of lists) {
    visit(entry);
  }
  return windows;
}

const SIGN_IN_LINK = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;
const NO_LOGIN = /Prompts are read only from|unexpected argument "acp|Usage:/;

export interface AgyLoginOptions {
  env: Record<string, string | undefined>;
  /** Receives the Google sign-in link as soon as agy prints it. */
  onUrl?: (url: string) => void;
  /** Supplies the one-time code the sign-in page shows; undefined aborts. */
  askCode: (url: string) => Promise<string | undefined>;
  startTimeoutMs?: number;
  finishTimeoutMs?: number;
  waitMs?: number;
  spawnImpl?: typeof spawnChildProcess;
}

export type AgyLoginResult = { ok: true } | { ok: false; error: string };

/**
 * Drive `agy acp --login`: agy prints Google's sign-in link, reads the code
 * from stdin and stores the token in the isolated HOME. The code is written
 * only to the child's stdin; nothing logs it or puts it in argv.
 */
export function runAgyLogin(
  agy: string,
  home: string,
  options: AgyLoginOptions
): Promise<AgyLoginResult> {
  const env = agyChildEnv(options.env, home);
  const spawnImpl = options.spawnImpl ?? spawnChildProcess;
  const startTimeoutMs = options.startTimeoutMs ?? 30_000;
  const finishTimeoutMs = options.finishTimeoutMs ?? 60_000;
  const waitMs = options.waitMs ?? 15 * 60_000;
  ensureAgyHome(home);
  return new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(agy, ['acp', '--login'], {
        env,
        cwd: tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({
        ok: false,
        error: `couldn't run agy: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    let out = '';
    let settled = false;
    let finishing = false;
    let linkHandled = false;
    let exited: { code: number | null; err?: Error } | null = null;
    const waiters: Array<() => void> = [];
    const stop = (): void => {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    };
    const settle = (value: AgyLoginResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(startTimer);
      clearTimeout(waitTimer);
      resolvePromise(value);
    };
    const lastLine = (text: string): string =>
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .pop() ?? '';
    const startTimer = setTimeout(() => {
      stop();
      settle({
        ok: false,
        error: `agy didn't print a sign-in link within ${Math.round(startTimeoutMs / 1000)}s${lastLine(out) ? ` (${lastLine(out)})` : ''}`,
      });
    }, startTimeoutMs);
    const waitTimer = setTimeout(() => stop(), waitMs);
    waitTimer.unref?.();

    const finish = async (code: string | undefined): Promise<AgyLoginResult> => {
      finishing = true;
      const value = String(code ?? '').trim();
      if (!value || /[\r\n]/.test(value)) {
        stop();
        return { ok: false, error: 'paste the code the sign-in page shows' };
      }
      if (exited) {
        return {
          ok: false,
          error: 'this sign-in is over (its link waits 15 minutes); start it again',
        };
      }
      const before = out.length;
      const done = new Promise<void>((resolveDone) => waiters.push(resolveDone));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolveLate) => {
        timer = setTimeout(() => resolveLate('late'), finishTimeoutMs);
      });
      try {
        child.stdin?.write(`${value}\n`);
        if ((await Promise.race([done, late])) === 'late') {
          stop();
          return {
            ok: false,
            error: `agy didn't finish the sign-in within ${Math.round(finishTimeoutMs / 1000)}s`,
          };
        }
      } finally {
        clearTimeout(timer);
      }
      if (settled) {
        return { ok: false, error: 'sign-in ended before it completed' };
      }
      const afterExit = exited as { code: number | null } | null;
      if (afterExit?.code === 0) {
        settle({ ok: true });
        return { ok: true };
      }
      const said = lastLine(out.slice(before)) || lastLine(out);
      if (/invalid_grant/.test(said)) {
        settle({
          ok: false,
          error: `Google turned the code away: mistyped, used already, or from another sign-in page. Start the sign-in again. (${said})`,
        });
        return { ok: false, error: said };
      }
      const result: AgyLoginResult = {
        ok: false,
        error: said || `agy exited with code ${afterExit?.code ?? 'unknown'}`,
      };
      settle(result);
      return result;
    };

    const read = (chunk: Buffer | string): void => {
      out += String(chunk);
      const link = SIGN_IN_LINK.exec(out)?.[0];
      if (!link || settled || linkHandled) {
        return;
      }
      linkHandled = true;
      // The link is out: only the wait timer governs from here. A human signing
      // in with Google easily takes longer than startTimeoutMs, which guards
      // "no link yet" alone.
      clearTimeout(startTimer);
      options.onUrl?.(link);
      void options
        .askCode(link)
        .then((code) => finish(code))
        .then((result) => settle(result))
        .catch((error: unknown) => {
          stop();
          settle({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => {
      /* child may exit before the code is written */
    });
    child.on('error', (error) => {
      exited = { code: null, err: error };
      for (const wake of waiters.splice(0)) {
        wake();
      }
      settle({ ok: false, error: `couldn't run agy: ${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(waitTimer);
      exited = exited ?? { code };
      for (const wake of waiters.splice(0)) {
        wake();
      }
      if (settled || finishing) {
        return;
      }
      if (NO_LOGIN.test(out) && !SIGN_IN_LINK.test(out)) {
        settle({
          ok: false,
          error: `this agy has no \`agy acp --login\` (needs agy >= ${AGY_MIN_VERSION}); install the managed copy with \`disclaude harness install agy\` or update agy manually (${AGY_MANUAL_INSTALL})`,
        });
        return;
      }
      settle({
        ok: false,
        error: `agy exited before printing a sign-in link${lastLine(out) ? `: ${lastLine(out)}` : ''}`,
      });
    });
  });
}

/** True when a probed agy help text advertises `--conversation`. */
export function agyHelpSupports(helpText: string, flag: string): boolean {
  return helpText.includes(flag);
}

/** Resolve an executable's real path for the managed copy, else itself. */
export function normalizeAgyBinaryPath(binary: string): string {
  return binary.includes('/') || binary.includes('\\') ? resolve(binary) : binary;
}
