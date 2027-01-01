import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { accessSync, closeSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { browserAgentEnv, resolveBrowserRuntimePath } from '@disclaude/core/browser-runtime';
import { browserStatus, diagnoseBrowserRuntime, prepareBrowserCommands, refreshBrowserRuntimeConnection, resolveBrowserUse, resolveCdpEndpoint } from './service.mjs';
import { startBrowserRuntime } from './runtime.js';
import { openCommandLock, tryCommandLock } from './command-lock.mjs';

const roots = new Set<string>();
const children = new Set<ReturnType<typeof spawn>>();
const services = new Set<{ stop(): Promise<void> }>();
const closers = new Set<() => Promise<void>>();
const ambientRuntimeRestores: Array<() => void> = [];
afterEach(async () => {
  await Promise.all([...children].map(child => new Promise<void>(done => {
    child.once('close', () => done());
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); }
  })));
  children.clear();
  await Promise.all([...services].map(service => service.stop()));
  services.clear();
  await Promise.all([...closers].map(close => close()));
  closers.clear();
  for (const root of roots) { rmSync(root, { recursive: true, force: true }); }
  roots.clear();
  for (const restore of ambientRuntimeRestores.splice(0)) { restore(); }
});

async function fixture() {
  // An agent session exports DISCLAUDE_BROWSER_RUNTIME into this process and
  // browserAgentEnv lets the ambient manifest win over the fixture's XDG root,
  // sending these launchers at the session's real identity directory. Strip it
  // so the suite stays hermetic when run inside the service.
  if (process.env.DISCLAUDE_BROWSER_RUNTIME) {
    const ambient = process.env.DISCLAUDE_BROWSER_RUNTIME;
    delete process.env.DISCLAUDE_BROWSER_RUNTIME;
    ambientRuntimeRestores.push(() => { process.env.DISCLAUDE_BROWSER_RUNTIME = ambient; });
  }
  const root = mkdtempSync(join(tmpdir(), 'dc-cli-lock-')); roots.add(root);
  const bin = join(root, 'upstream'); mkdirSync(bin);
  const executable = join(bin, 'browser-use');
  writeFileSync(executable, `#!${process.execPath}
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
if (process.argv[2] === '--reload') process.exit(0);
const input = readFileSync(0, 'utf8');
const op = JSON.parse(input);
if (op.pidFile) writeFileSync(op.pidFile, String(process.pid));
if (op.events) appendFileSync(op.events, op.name + ':start\\n');
if (op.inspect) console.log(JSON.stringify({args: process.argv.slice(2), input, cwd: process.cwd(), endpoint: process.env.BU_CDP_WS, runtime: process.env.BH_RUNTIME_DIR}));
setTimeout(() => {
  if (op.events) appendFileSync(op.events, op.name + ':end\\n');
  process.stdout.write(op.stdout || ''); process.stderr.write(op.stderr || '');
  process.exit(op.code || 0);
}, op.ms || 0);
`, { mode: 0o700 });
  let browserId: string = randomUUID();
  const setBrowserId = (id: string) => { browserId = id; };
  // The spawned wrapper re-runs discovery with its own fetch against the
  // recorded HTTP endpoint, so discovery is served by a real local listener
  // (an in-process mock would be unreachable from the child). The websocket it
  // advertises points at a dead port: discovery only parses the URL.
  const server = createServer((_request, response) => {
    response.setHeader('connection', 'close');
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:9999/devtools/browser/${browserId}` }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) { throw new Error('Fixture discovery endpoint is unavailable'); }
  closers.add(() => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: root,
    BU_CDP_URL: `http://127.0.0.1:${address.port}`,
    DISCLAUDE_CONFIG_PATH: join(root, 'config.json'), DISCLAUDE_CHROMIUM_CONFIG: join(root, 'missing.json') };
  const fetchImpl = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:9999/devtools/browser/${browserId}` }))));
  const start = async (values = env) => {
    const service = await prepareBrowserCommands({ env: values, fetchImpl });
    services.add(service);
    const path = resolveBrowserRuntimePath(values);
    const data = JSON.parse(readFileSync(path, 'utf8'));
    roots.add(data.directory);
    return { service, path, data, taskEnv: browserAgentEnv(values) };
  };
  const initial = await start();
  const run = (op: Record<string, unknown>, args: string[] = [], taskEnv = initial.taskEnv) => {
    const child = spawn(join(dirname(taskEnv.DISCLAUDE_BROWSER_RUNTIME!), 'bin/browser-use'), args,
      { cwd: root, env: taskEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const result = new Promise<{code: number | null; signal: string | null; stdout: string; stderr: string}>((done, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => { children.delete(child); done({ code, signal, stdout, stderr }); });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(op));
    return { child, result };
  };
  return { root, env, start, run, executable, setBrowserId, fetchImpl, ...initial };
}

describe('transparent browser-use command coordination', () => {
  it('recovers a reused legacy PID while preserving a live legacy owner', async () => {
    const f = await fixture();
    await f.service.stop();
    const legacy = { ...f.data };
    delete legacy.ownerLock;
    writeFileSync(f.path, JSON.stringify(legacy));
    await expect(f.start()).rejects.toThrow(/already belong/);
    const previousIncarnation = new Date(Date.now() - (process.uptime() + 60) * 1000);
    utimesSync(f.path, previousIncarnation, previousIncarnation);
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
    const recovered = await f.start();
    expect(recovered.data.pid).toBe(process.pid);
    expect(recovered.data.instance).not.toBe(legacy.instance);
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('fences a live owner and reclaims its abandoned lock after SIGKILL and PID reuse', async () => {
    const f = await fixture();
    await f.service.stop();
    const module = new URL('./service.mjs', import.meta.url).href;
    const script = `import { prepareBrowserCommands } from ${JSON.stringify(module)};
      await prepareBrowserCommands({ fetchImpl: async () => new Response(JSON.stringify({
        webSocketDebuggerUrl: ${JSON.stringify(f.data.browserEnv.BU_CDP_WS)}
      })) });
      setInterval(() => {}, 1000);`;
    const owner = spawn(process.execPath, ['--input-type=module', '-e', script], { env: f.env, stdio: 'ignore' });
    children.add(owner);
    const closed = new Promise<void>(resolve => owner.once('close', () => { children.delete(owner); resolve(); }));
    await vi.waitFor(() => expect(JSON.parse(readFileSync(f.path, 'utf8')).pid).toBe(owner.pid));
    await expect(f.start()).rejects.toThrow(/already belong/);
    owner.kill('SIGKILL');
    await closed;
    const abandoned = JSON.parse(readFileSync(f.path, 'utf8'));
    writeFileSync(f.path, JSON.stringify({ ...abandoned, pid: process.pid }));
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
    const recovered = await f.start();
    expect(recovered.data.instance).not.toBe(abandoned.instance);
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('keeps validating a live owner after its service.lock object is replaced (#5474)', async () => {
    const f = await fixture();
    const lock = join(dirname(f.path), 'service.lock');
    expect(f.data.ownerLockInode).toBe(statSync(lock).ino);
    // A tmp cleaner moved the locked object away and left a fresh unlocked file
    // at the path; the owner still holds its kernel lock on the moved object.
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    expect(browserStatus(f.path).state).toBe('idle');
    // Pre-inode manifests (deployed before #5474) heal through the same fallback.
    const healed = JSON.parse(readFileSync(f.path, 'utf8'));
    delete healed.ownerLockInode;
    writeFileSync(f.path, JSON.stringify(healed));
    expect(browserStatus(f.path).state).toBe('idle');
    await f.service.stop();
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
  });

  it('still retires a PID-reused owner whose service.lock object was replaced (#5474)', async () => {
    const f = await fixture();
    const lock = join(dirname(f.path), 'service.lock');
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    // The manifest predates this PID's incarnation: reuse, not ownership.
    const previousIncarnation = new Date(Date.now() - (process.uptime() + 60) * 1000);
    utimesSync(f.path, previousIncarnation, previousIncarnation);
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
    const recovered = await f.start();
    expect(recovered.data.instance).not.toBe(f.data.instance);
    expect(browserStatus(recovered.path).state).toBe('idle');
  });

  it('heals drifted service.lock ownership on refresh instead of fencing a live owner (#5474)', async () => {
    const f = await fixture();
    const lock = join(dirname(f.path), 'service.lock');
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    // The live owner still validates for reads; the refresh must not treat the
    // fresh unlocked path file as proof the owner died.
    const onEvent = vi.fn();
    const refreshed = await refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl, onEvent });
    expect(refreshed.instance).toBe(f.data.instance);
    const healed = JSON.parse(readFileSync(f.path, 'utf8'));
    expect(healed.ownerLockInode).toBeNull();
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'browser-owner-evidence-refreshed' }));
    expect(browserStatus(f.path).state).toBe('idle');
    // A browser id change (the real --reload outcome) migrates on the healed
    // evidence instead of failing with "owner is not live".
    const second = randomUUID();
    f.setBrowserId(second);
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    const migrated = JSON.parse(readFileSync(f.path, 'utf8'));
    expect(migrated.browserEnv.BU_CDP_WS).toContain(second);
    expect(migrated.ownerLockInode).toBeNull();
    roots.add(migrated.directory);
    expect(browserStatus(f.path).state).toBe('idle');
    await f.service.stop();
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
  });

  it('does not let a second service steal commands after service.lock drift with a live owner (#5474)', async () => {
    const f = await fixture();
    const lock = join(dirname(f.path), 'service.lock');
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    await expect(f.start()).rejects.toThrow(/already belong/);
    expect(browserStatus(f.path).state).toBe('idle');
    await f.service.stop();
    const recovered = await f.start();
    expect(browserStatus(recovered.path).state).toBe('idle');
  });

  it('releases service ownership when a startup write fails', async () => {
    const f = await fixture();
    await f.service.stop();
    const launcher = join(dirname(f.path), 'bin', 'browser-use');
    mkdirSync(launcher);
    await expect(f.start()).rejects.toThrow(/EISDIR/);
    rmSync(launcher, { recursive: true });
    const recovered = await f.start();
    expect(browserStatus(recovered.path).state).toBe('idle');
  });

  it('passes arguments, stdin, cwd, output and exit code to the installed CLI', async () => {
    const f = await fixture();
    const op = { inspect: true, stderr: 'upstream stderr', code: 7 };
    const result = await f.run(op, ['argument with spaces', '--flag']).result;
    expect(result.code).toBe(7);
    expect(result.stderr).toContain('upstream stderr');
    expect(result.stderr).toContain('"stage":"unknown"');
    expect(JSON.parse(result.stdout)).toMatchObject({ args: ['argument with spaces', '--flag'], input: JSON.stringify(op), cwd: realpathSync(f.root),
      endpoint: f.data.browserEnv.BU_CDP_WS, runtime: f.data.directory });
    expect(browserStatus(f.path).state).toBe('interrupted');
    const blocked = await f.run({ stdout: 'must-not-run' }).result;
    expect(blocked.stdout).toBe(''); expect(blocked.stderr).toContain('outcome may be unknown');
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    expect((await f.run({ stdout: 'recovered' }).result).stdout).toBe('recovered');
  });

  it('serializes the whole invocation across projects and service configurations', async () => {
    const f = await fixture();
    const second = await f.start({ ...f.env, DISCLAUDE_CONFIG_PATH: join(f.root, 'other.json') });
    expect(second.data.directory).toBe(f.data.directory);
    const events = join(f.root, 'events'), pidFile = join(f.root, 'pid');
    const first = f.run({ name: 'a', ms: 300, events, pidFile });
    await vi.waitFor(() => accessSync(pidFile));
    expect(browserStatus(f.path).state).toBe('busy');
    const next = f.run({ name: 'b', events }, [], second.taskEnv);
    expect((await first.result).code).toBe(0); expect((await next.result).code).toBe(0);
    expect(readFileSync(events, 'utf8')).toBe('a:start\na:end\nb:start\nb:end\n');
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('keeps the lock in the actual CLI after SIGKILL of its wrapper', async () => {
    const f = await fixture();
    const pidFile = join(f.root, 'actual.pid'), events = join(f.root, 'events');
    const first = f.run({ name: 'a', ms: 700, pidFile, events });
    await vi.waitFor(() => accessSync(pidFile));
    first.child.kill('SIGKILL');
    await delay(50);
    expect(browserStatus(f.path).state).toBe('busy');
    const next = f.run({ name: 'b', events });
    expect((await first.result).signal).toBe('SIGKILL');
    const result = await next.result;
    expect(result.code).not.toBe(0); expect(result.stderr).toContain('outcome may be unknown');
    expect(readFileSync(events, 'utf8')).toBe('a:start\na:end\n');
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    expect((await f.run({ name: 'c', events }).result).code).toBe(0);
  });

  it('cancels a waiting invocation without executing it or disturbing the holder', async () => {
    const f = await fixture();
    const pidFile = join(f.root, 'pid'), events = join(f.root, 'events');
    const holder = f.run({ name: 'a', ms: 500, pidFile, events });
    await vi.waitFor(() => accessSync(pidFile));
    const waiter = f.run({ name: 'b', events });
    await delay(100); waiter.child.kill('SIGTERM');
    expect((await waiter.result).code).not.toBe(0);
    expect((await holder.result).code).toBe(0);
    expect(readFileSync(events, 'utf8')).toBe('a:start\na:end\n');
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('withdraws availability and cancels an active command on service stop', async () => {
    const f = await fixture();
    const pidFile = join(f.root, 'pid'), events = join(f.root, 'events');
    const active = f.run({ name: 'a', ms: 3000, pidFile, events });
    await vi.waitFor(() => accessSync(pidFile));
    await f.service.stop();
    expect((await active.result).signal).toBe('SIGTERM');
    expect(readFileSync(events, 'utf8')).toBe('a:start\n');
    expect(() => browserStatus(f.path)).toThrow(/unavailable/);
    expect(existsSync(join(f.data.directory, 'command.lock'))).toBe(true);
    expect(existsSync(join(f.data.directory, 'interrupted.json'))).toBe(true);
  });

  it('does not unblock after reload reports success but the recorded daemon remains alive', async () => {
    const f = await fixture();
    writeFileSync(join(f.data.directory, 'bu.pid'), JSON.stringify({ pid: process.pid }));
    const reload = await f.run({}, ['--reload']).result;
    expect(reload.code).not.toBe(0);
    expect(reload.stderr).toContain('termination is unconfirmed');
    expect(browserStatus(f.path).state).toBe('interrupted');
    expect((await f.run({ stdout: 'must-not-run' }).result).stdout).toBe('');
  });

  it('ignores the generated wrapper during upstream discovery and never guesses Python', async () => {
    const f = await fixture();
    expect(resolveBrowserUse(f.taskEnv, '/other/bin')).toBe(f.executable);
    expect(() => resolveBrowserUse({ PATH: '/definitely-not-installed' }, '')).toThrow(/browser-use CLI/);
  });

  it('prefers installed CDP config and does not hide invalid config behind a fallback', async () => {
    const f = await fixture();
    writeFileSync(f.env.DISCLAUDE_CHROMIUM_CONFIG, JSON.stringify({ version: 1, environment: { CHROMIUM_CDP_PORT: '4567' } }));
    expect(resolveCdpEndpoint(f.env)).toBe('http://127.0.0.1:4567');
    writeFileSync(f.env.DISCLAUDE_CHROMIUM_CONFIG, '{}');
    expect(() => resolveCdpEndpoint(f.env)).toThrow(/invalid/);
  });

  it('fails before executing anything when its runtime manifest is unavailable', async () => {
    const f = await fixture();
    const result = await f.run({ stdout: 'must-not-run' }, [], { ...f.taskEnv, DISCLAUDE_BROWSER_RUNTIME: join(f.root, 'missing', 'runtime.json') }).result.catch(error => ({ code: 1, stdout: '', stderr: error.message }));
    expect(result.code).not.toBe(0); expect(result.stdout).toBe('');
  });

  it('migrates the runtime manifest after --reload when the browser changed (#5427)', async () => {
    const f = await fixture();
    const second = randomUUID();
    f.setBrowserId(second);
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    const migrated = JSON.parse(readFileSync(f.path, 'utf8'));
    expect(migrated.browserEnv.BU_CDP_WS).toContain(second);
    expect(migrated.directory).not.toBe(f.data.directory);
    expect(migrated.instance).toBe(f.data.instance);
    roots.add(migrated.directory);
    const inspected = await f.run({ inspect: true }).result;
    expect(JSON.parse(inspected.stdout).endpoint).toContain(second);
    expect(JSON.parse(inspected.stdout).runtime).toBe(migrated.directory);
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('re-validates the pinned websocket before a normal attach and self-heals after a browser restart (#5427)', async () => {
    const f = await fixture();
    const staleId = f.data.browserEnv.BU_CDP_WS.split('/').pop()!;
    const second = randomUUID();
    f.setBrowserId(second); // Same HTTP endpoint, rotated /devtools/browser/<id>.
    const inspected = await f.run({ inspect: true }).result;
    expect(inspected.code).toBe(0);
    const reported = JSON.parse(inspected.stdout);
    // The invocation attaches through the CURRENT identity, not the stale pin.
    expect(reported.endpoint).toContain(second);
    expect(reported.endpoint).not.toContain(staleId);
    const migrated = JSON.parse(readFileSync(f.path, 'utf8'));
    expect(migrated.browserEnv.BU_CDP_WS).toContain(second);
    expect(migrated.directory).not.toBe(f.data.directory);
    expect(reported.runtime).toBe(migrated.directory);
    roots.add(migrated.directory);
    expect(inspected.stderr).toContain('browser-connection-refreshed');
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('refreshes in place without migration while the browser id is unchanged (#5427)', async () => {
    const f = await fixture();
    const onEvent = vi.fn();
    const refreshed = await refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl, onEvent });
    expect(refreshed.directory).toBe(f.data.directory);
    expect(refreshed.instance).toBe(f.data.instance);
    expect(onEvent).not.toHaveBeenCalled();
    expect(browserStatus(f.path).state).toBe('idle');
  });

  it('refuses a migration into a busy identity or without a live owner (#5427)', async () => {
    const f = await fixture();
    const second = randomUUID();
    f.setBrowserId(second);
    const identity = createHash('sha256').update(second).digest('hex').slice(0, 24);
    const directory = join(dirname(f.data.directory), identity);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    roots.add(directory);
    const busy = openCommandLock(join(directory, 'command.lock'));
    try {
      expect(tryCommandLock(busy)).toBe(true);
      await expect(refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl })).rejects.toThrow(/busy/);
    } finally { closeSync(busy); }
    await f.service.stop();
    await expect(refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl })).rejects.toThrow(/unavailable/);
  });
});

describe('browser runtime diagnosis (#5601)', () => {
  it('reports an available runtime with the manifest endpoint and path', async () => {
    const f = await fixture();
    const diagnosis = diagnoseBrowserRuntime(f.env);
    expect(diagnosis.available).toBe(true);
    expect(diagnosis.state).toBe('idle');
    expect(diagnosis.endpoint).toBe(f.data.browserEnv.BU_CDP_URL);
    expect(diagnosis.endpointSource).toBe('runtime.json');
    expect(diagnosis.runtimePath).toBe(f.path);
    expect(diagnosis.lastError).toBeNull();
    expect(diagnosis.remedy).toBeNull();
  });

  it('distinguishes corrupt, stale and missing manifests instead of a bare ENOENT', async () => {
    const f = await fixture();
    writeFileSync(f.path, '{not json');
    const corrupt = diagnoseBrowserRuntime(f.env);
    expect(corrupt.available).toBe(false);
    expect(corrupt.state).toBe('unavailable');
    expect(corrupt.lastError).toMatch(/not valid JSON/);
    expect(corrupt.remedy).toMatch(/[Rr]estart/);
    expect(corrupt.endpointSource).toBe('env'); // chromium config absent: BU_CDP_URL fallback
    expect(corrupt.endpoint).toBe(f.env.BU_CDP_URL);
    const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = exited.pid!;
    await new Promise<void>(done => exited.once('close', () => done()));
    writeFileSync(f.path, JSON.stringify({ ...f.data, pid: deadPid }));
    const stale = diagnoseBrowserRuntime(f.env);
    expect(stale.available).toBe(false);
    expect(stale.lastError).toMatch(new RegExp(`pid ${deadPid}.*no longer running`));
    expect(stale.remedy).toMatch(/[Rr]estart/);
    rmSync(f.path);
    const missing = diagnoseBrowserRuntime(f.env);
    expect(missing.available).toBe(false);
    expect(missing.lastError).toMatch(/does not exist/);
    expect(missing.endpoint).toBe(f.env.BU_CDP_URL);
    expect(missing.endpointSource).toBe('env');
  });

  it('explains a set-but-empty BU_CDP_URL and reports no endpoint', async () => {
    const f = await fixture();
    rmSync(f.path);
    const diagnosis = diagnoseBrowserRuntime({ ...f.env, BU_CDP_URL: '' });
    expect(diagnosis.available).toBe(false);
    expect(diagnosis.endpointSource).toBe('none');
    expect(diagnosis.endpoint).toBeNull();
    expect(diagnosis.notes).toEqual(['BU_CDP_URL is set but empty; it is treated as unset']);
    expect(diagnosis.lastError).toContain('BU_CDP_URL is set but empty');
    expect(diagnosis.remedy).toMatch(/[Rr]estart/);
  });

  it('surfaces the installed chromium-cdp.json as the container endpoint source', async () => {
    const f = await fixture();
    rmSync(f.path);
    writeFileSync(f.env.DISCLAUDE_CHROMIUM_CONFIG,
      JSON.stringify({ version: 1, environment: { CHROMIUM_CDP_ADDRESS: '127.0.0.1', CHROMIUM_CDP_PORT: '4567' } }));
    const configured = diagnoseBrowserRuntime(f.env);
    expect(configured.endpointSource).toBe('container');
    expect(configured.endpoint).toBe('http://127.0.0.1:4567');
    expect(configured.lastError).not.toMatch(/BU_CDP_URL/);
    writeFileSync(f.env.DISCLAUDE_CHROMIUM_CONFIG, '{}');
    const invalid = diagnoseBrowserRuntime(f.env);
    expect(invalid.endpointSource).toBe('none');
    expect(invalid.lastError).toMatch(/configuration is invalid/i);
    expect(invalid.remedy).toMatch(/chromium-cdp\.json/);
  });

  it('keeps the runtime pointer when BU_CDP_URL is set but empty', async () => {
    const saved = ['BU_CDP_URL', 'DISCLAUDE_BROWSER_RUNTIME', 'DISCLAUDE_CHROMIUM_CONFIG']
      .map(key => [key, process.env[key]] as const);
    process.env.BU_CDP_URL = '';
    process.env.DISCLAUDE_BROWSER_RUNTIME = '/tmp/ambient-runtime.json';
    process.env.DISCLAUDE_CHROMIUM_CONFIG = join(tmpdir(), `dc-no-cdp-${randomUUID()}.json`);
    try {
      await expect(startBrowserRuntime(process.env)).resolves.toBeUndefined();
      expect(process.env.DISCLAUDE_BROWSER_RUNTIME).toBe('/tmp/ambient-runtime.json');
      delete process.env.BU_CDP_URL;
      await expect(startBrowserRuntime(process.env)).resolves.toBeUndefined();
      expect(process.env.DISCLAUDE_BROWSER_RUNTIME).toBeUndefined();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
      }
    }
  });
});

describe('launcher re-publish while the owner is live (#5805)', () => {
  it('diagnoses a removed launcher, re-publishes it in place and reports idle', async () => {
    const f = await fixture();
    const launcher = join(dirname(f.path), 'bin', 'browser-use');
    rmSync(launcher);
    const diagnosis = diagnoseBrowserRuntime(f.env);
    expect(diagnosis.available).toBe(true);
    expect(diagnosis.state).toBe('idle');
    expect(diagnosis.lastError).toBeNull();
    expect(diagnosis.remedy).toBeNull();
    expect(diagnosis.notes).toEqual([expect.stringMatching(/launcher is missing at .+bin\/browser-use; re-published in place$/)]);
    expect(readFileSync(launcher, 'utf8')).toContain('disclaude-browser-launcher');
    expect(statSync(launcher).mode & 0o777).toBe(0o700);
    expect((await f.run({ stdout: 'healed' }).result).stdout).toBe('healed');
    // Healthy again: the next diagnosis carries no note.
    expect(diagnoseBrowserRuntime(f.env).notes).toBeUndefined();
  });

  it('reflects a launcher it cannot re-publish as unavailable, then heals once it can', async () => {
    const f = await fixture();
    const launcher = join(dirname(f.path), 'bin', 'browser-use');
    rmSync(launcher);
    mkdirSync(launcher); // rename over a directory cannot replace it
    const blocked = diagnoseBrowserRuntime(f.env);
    expect(blocked.available).toBe(false);
    expect(blocked.state).toBe('unavailable');
    expect(blocked.lastError).toMatch(/re-publishing it failed/);
    expect(blocked.remedy).toMatch(/Restart the Disclaude service/);
    expect(f.service.unavailable).toBe(true); // /api/status.browserIc follows
    rmdirSync(launcher);
    expect(f.service.unavailable).toBe(false);
    expect(readFileSync(launcher, 'utf8')).toContain('disclaude-browser-launcher');
  });

  it('reports a foreign or relocated launcher without overwriting it', async () => {
    const f = await fixture();
    const launcher = join(dirname(f.path), 'bin', 'browser-use');
    writeFileSync(launcher, '#!/bin/sh\necho upstream\n', { mode: 0o700 });
    const foreign = diagnoseBrowserRuntime(f.env);
    expect(foreign.available).toBe(false);
    expect(foreign.lastError).toMatch(/is not a Disclaude launcher/);
    expect(foreign.remedy).toMatch(/Remove or repair .+bin\/browser-use/);
    expect(readFileSync(launcher, 'utf8')).toBe('#!/bin/sh\necho upstream\n');
    expect(f.service.unavailable).toBe(true);
    writeFileSync(launcher, `#!/bin/sh\n# disclaude-browser-launcher\nexec '${process.execPath}' '/elsewhere/client.mjs' "$@"\n`, { mode: 0o700 });
    const relocated = diagnoseBrowserRuntime(f.env);
    expect(relocated.available).toBe(false);
    expect(relocated.lastError).toMatch(/targets another Disclaude installation/);
    expect(readFileSync(launcher, 'utf8')).toContain('/elsewhere/client.mjs');
  });
});

describe('runtime root and command.lock drift (#5805 requests 3+5)', () => {
  it('re-publishes a launcher its live owner lost on the first status read; only an unre-publishable one is unavailable', async () => {
    const f = await fixture();
    const launcher = join(dirname(f.path), 'bin', 'browser-use');
    // Manifest valid, launcher gone: the owner heals it in place.
    rmSync(launcher);
    expect(browserStatus(f.path).state).toBe('idle');
    expect(f.service.unavailable).toBe(false);
    expect(readFileSync(launcher, 'utf8')).toContain('disclaude-browser-launcher');
    expect(statSync(launcher).mode & 0o777).toBe(0o700);
    expect(diagnoseBrowserRuntime(f.env).notes).toBeUndefined();
    // A launcher the owner cannot replace keeps the runtime unavailable.
    rmSync(launcher); mkdirSync(launcher);
    expect(f.service.unavailable).toBe(true);
    expect(diagnoseBrowserRuntime(f.env).available).toBe(false);
    rmdirSync(launcher);
    expect(f.service.unavailable).toBe(false);
    expect((await f.run({ stdout: 'healed' }).result).stdout).toBe('healed');
  });

  it('keeps a running invocation fenced when its command.lock object is replaced', async () => {
    const f = await fixture();
    const lock = join(f.data.directory, 'command.lock');
    const pidFile = join(f.root, 'pid'), events = join(f.root, 'events');
    const holder = f.run({ name: 'a', ms: 700, pidFile, events });
    await vi.waitFor(() => accessSync(pidFile));
    const recorded = JSON.parse(readFileSync(join(f.data.directory, 'interrupted.json'), 'utf8'));
    expect(recorded.commandLockInode).toBe(statSync(lock).ino);
    // A tmp cleaner moved the locked object away and left a fresh unlocked file
    // at the path; the invocation still holds its kernel lock on the moved object.
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    expect(statSync(lock).ino).not.toBe(recorded.commandLockInode);
    expect(browserStatus(f.path).state).toBe('busy');
    const blocked = await f.run({ name: 'b', events }).result;
    expect(blocked.code).not.toBe(0);
    expect(blocked.stdout).toBe('');
    expect(blocked.stderr).toMatch(/\(pid \d+\) still holds the browser command lock; wait for it to finish\n$/);
    const reload = await f.run({}, ['--reload']).result;
    expect(reload.code).not.toBe(0);
    expect(reload.stderr).toMatch(/still holds the browser command lock; wait for it to finish and retry --reload\n$/);
    expect(browserStatus(f.path).state).toBe('busy');
    expect((await holder.result).code).toBe(0);
    // The holder ended: its marker is gone and the fresh object is the lock now.
    expect(browserStatus(f.path).state).toBe('idle');
    expect(readFileSync(events, 'utf8')).toBe('a:start\na:end\n');
    expect((await f.run({ name: 'c', events }).result).code).toBe(0);
    expect(readFileSync(events, 'utf8')).toBe('a:start\na:end\nc:start\nc:end\n');
  });

  it('leaves a dead or PID-reused drifted holder as an interrupted outcome that --reload recovers', async () => {
    const f = await fixture();
    const lock = join(f.data.directory, 'command.lock');
    renameSync(lock, `${lock}.moved`);
    writeFileSync(lock, '', { mode: 0o600 });
    const marker = join(f.data.directory, 'interrupted.json');
    const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = exited.pid!;
    await new Promise<void>(done => exited.once('close', () => done()));
    // Dead holder: the #5474 boundary falls back to the PID evidence.
    writeFileSync(marker, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), daemonPid: undefined, commandLockInode: 1 }));
    expect(browserStatus(f.path).state).toBe('interrupted');
    // PID reuse: this PID's incarnation predates the marker, so it is not the holder.
    writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), daemonPid: undefined, commandLockInode: 1 }));
    const previousIncarnation = new Date(Date.now() - (process.uptime() + 60) * 1000);
    utimesSync(marker, previousIncarnation, previousIncarnation);
    expect(browserStatus(f.path).state).toBe('interrupted');
    expect((await f.run({ stdout: 'must-not-run' }).result).stdout).toBe('');
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    expect(browserStatus(f.path).state).toBe('idle');
    expect((await f.run({ stdout: 'recovered' }).result).stdout).toBe('recovered');
  });

  it('refuses a migration into an identity whose drifted lock still has a live holder (#5427)', async () => {
    const f = await fixture();
    const second = randomUUID();
    f.setBrowserId(second);
    const identity = createHash('sha256').update(second).digest('hex').slice(0, 24);
    const directory = join(dirname(f.data.directory), identity);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    roots.add(directory);
    const marker = join(directory, 'interrupted.json');
    // The path lock is free, but its marker's holder (this live process) holds a different object.
    writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), daemonPid: undefined, commandLockInode: 1 }), { mode: 0o600 });
    await expect(refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl })).rejects.toThrow(/busy/);
    const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = exited.pid!;
    await new Promise<void>(done => exited.once('close', () => done()));
    // Once the holder is dead the marker is a plain interrupted outcome, not a fence.
    writeFileSync(marker, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), daemonPid: undefined, commandLockInode: 1 }), { mode: 0o600 });
    const migrated = await refreshBrowserRuntimeConnection({ env: f.taskEnv, fetchImpl: f.fetchImpl });
    expect(migrated.directory).toBe(directory);
    expect(browserStatus(f.path).state).toBe('interrupted');
    expect((await f.run({}, ['--reload']).result).code).toBe(0);
    expect(browserStatus(f.path).state).toBe('idle');
  });
});
