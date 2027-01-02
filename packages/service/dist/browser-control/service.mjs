/** Prepare a transparent CLI launcher. No coordinator server or Python runtime. */
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, closeSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveBrowserRuntimePath } from "../../../core/dist/utils/browser-env.js";
import { openCommandLock, tryCommandLock } from './command-lock.mjs';
import { discoverCdp } from './diagnostics.mjs';
function chromiumConfigPath(env) {
    const path = env.DISCLAUDE_CHROMIUM_CONFIG ||
        join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'disclaude', 'chromium-cdp.json');
    if (!isAbsolute(path))
        throw new Error('Chromium configuration path must be absolute');
    return path;
}
export function hasChromiumCdpConfiguration(env = process.env) {
    return existsSync(chromiumConfigPath(env)) || Boolean(env.BU_CDP_URL?.trim());
}
export function processExists(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error?.code !== 'ESRCH';
    }
}
// Legacy manifests have no kernel-held owner lock. A live PID may have been
// reused after a container restart; its process cannot own an older manifest.
// ps truncates the start time to seconds, so only a strictly older file proves
// reuse. Unknown process metadata retains the conservative legacy behavior.
function legacyOwnerIsLive(runtime, path) {
    if (!processExists(runtime.pid))
        return false;
    const result = spawnSync('ps', ['-p', String(runtime.pid), '-o', 'lstart='], {
        encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000,
    });
    const parts = /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d+)$/u.exec(result.stdout?.trim() || '');
    if (result.status !== 0 || !parts)
        return true;
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(parts[1]);
    if (month < 0)
        return true;
    const started = Date.UTC(+parts[6], month, +parts[2], +parts[3], +parts[4], +parts[5]);
    return statSync(path).mtimeMs >= started;
}
function ownerLockPath(path) { return join(dirname(path), 'service.lock'); }
function outcomeMarkerPath(directory) { return join(directory, 'interrupted.json'); }
// #5805 request 5: the identity directory's command.lock lives under /tmp,
// so a tmp cleaner can replace the object a running invocation still holds its
// kernel lock on. The path lock then opens a fresh, unlocked object and no
// longer proves the command finished. Every invocation records the inode it
// actually holds in interrupted.json; on drift the #5474 boundary applies: a
// live holder (PID/lstart/mtime evidence) keeps the identity busy, only a dead
// or PID-reused holder leaves the marker as a plain interrupted outcome for
// --reload to recover. Returns the live holder's marker, or null.
export function driftedCommandHolder(directory, fd) {
    const markerPath = outcomeMarkerPath(directory);
    let marker;
    try {
        marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    }
    catch {
        return null;
    }
    if (typeof marker?.commandLockInode !== 'number' || marker.commandLockInode === fstatSync(fd).ino)
        return null;
    return legacyOwnerIsLive(marker, markerPath) ? marker : null;
}
// #5474: a tmp cleaner (or a crash mid-replace) can move or recreate
// service.lock while the owner still holds its kernel lock on the ORIGINAL
// object. Probing the path then opens a fresh, unlocked object and no longer
// proves the owner is gone. When the path's inode differs from the recorded
// one — or an older manifest recorded none — fall back to the legacy
// PID/lstart/mtime check, which a live owner still satisfies and a dead or
// PID-reused owner fails.
function acquiredLockProvesOwnerGone(runtime, path, fd) {
    const inode = fstatSync(fd).ino;
    if (typeof runtime.ownerLockInode === 'number' && runtime.ownerLockInode === inode)
        return true;
    return !legacyOwnerIsLive(runtime, path);
}
function runtimeOwnerIsLive(runtime, path) {
    if (!processExists(runtime.pid))
        return false;
    if (runtime.ownerLock !== 1)
        return legacyOwnerIsLive(runtime, path);
    const fd = openCommandLock(ownerLockPath(path));
    try {
        if (!tryCommandLock(fd))
            return true;
        return !acquiredLockProvesOwnerGone(runtime, path, fd);
    }
    finally {
        closeSync(fd);
    }
}
export function resolveCdpEndpoint(env) {
    return resolveCdpConfiguration(env).endpoint;
}
export function resolveCdpConfiguration(env) {
    let document;
    try {
        document = JSON.parse(readFileSync(chromiumConfigPath(env), 'utf8'));
    }
    catch (error) {
        if (error?.code !== 'ENOENT')
            throw new Error(`Cannot read installed Chromium CDP configuration: ${error.message}`);
        let parsed;
        try {
            parsed = new URL(env.BU_CDP_URL?.trim());
        }
        catch {
            throw new Error('No valid installed Chromium CDP configuration or BU_CDP_URL');
        }
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
            throw new Error('BU_CDP_URL must be an HTTP(S) endpoint without credentials, query, or fragment');
        }
        return { endpoint: parsed.href.replace(/\/+$/u, ''), endpointSource: 'BU_CDP_URL' };
    }
    if (!document || document.version !== 1 || !document.environment || typeof document.environment !== 'object' || Array.isArray(document.environment)) {
        throw new Error('The installed Chromium CDP configuration is invalid');
    }
    const { CHROMIUM_CDP_ADDRESS: address = '127.0.0.1', CHROMIUM_CDP_PORT: port = '9222' } = document.environment;
    if (typeof address !== 'string' || typeof port !== 'string' || !/^[a-zA-Z0-9.:[\]-]+$/.test(address) ||
        !/^\d+$/.test(port) || +port < 1 || +port > 65535)
        throw new Error('Invalid installed Chromium CDP address or port');
    return { endpoint: `http://${address.includes(':') && !address.startsWith('[') ? `[${address}]` : address}:${port}`,
        endpointSource: 'installed-chromium-config' };
}
function privateDirectory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
        throw new Error(`Browser runtime directory must be private and owned: ${path}`);
    }
}
// #5805: the launcher is a deterministic shim the owner writes once at startup,
// beside the manifest and (on macOS launchd) under /tmp. A tmp cleaner can remove
// it while the manifest and owner lock stay valid; every skill invocation then
// fails before its business script runs and no code path re-published it. Once
// readBrowserRuntime has proven the owner live, re-publishing the same bytes in
// place is safe: the write is atomic (temp + rename) and a foreign or relocated
// launcher is reported and left alone.
function launcherPath(runtimePath) { return join(dirname(runtimePath), 'bin', 'browser-use'); }
function launcherClient() { return fileURLToPath(new URL('./client.mjs', import.meta.url)); }
function launcherContent() {
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    return `#!/bin/sh\n# disclaude-browser-launcher\nexec ${quote(process.execPath)} ${quote(launcherClient())} "$@"\n`;
}
/** Why the launcher run.sh execs is unusable; code null = healthy. `repairable` = safe to re-publish. */
export function inspectBrowserLauncher(runtimePath) {
    const path = launcherPath(runtimePath);
    try {
        accessSync(path, constants.X_OK);
    }
    catch (error) {
        return { path, repairable: true, ...(error?.code === 'ENOENT'
                ? { code: 'missing', detail: `coordinated browser launcher is missing at ${path}` }
                : { code: 'not-executable', detail: `coordinated browser launcher at ${path} is not executable` }) };
    }
    let content;
    try {
        content = readFileSync(path, 'utf8');
    }
    catch {
        return { path, code: 'unreadable', repairable: true, detail: `coordinated browser launcher at ${path} cannot be read` };
    }
    // Same client as this installation: the exact template or an older one.
    if (content === launcherContent() || (content.includes('disclaude-browser-launcher') && content.includes(launcherClient()))) {
        return { path, code: null, repairable: false, detail: null };
    }
    return { path, repairable: false, ...(content.includes('disclaude-browser-launcher')
            ? { code: 'relocated', detail: `coordinated browser launcher at ${path} targets another Disclaude installation` }
            : { code: 'foreign', detail: `coordinated browser launcher at ${path} is not a Disclaude launcher` }) };
}
/** Atomic, idempotent re-publish of the launcher; only after the owner is verified live. Throws when it cannot. */
export function republishBrowserLauncher(runtimePath) {
    const path = launcherPath(runtimePath);
    privateDirectory(dirname(path));
    const temporary = `${path}.${process.pid}.republish.tmp`;
    try {
        writeFileSync(temporary, launcherContent(), { flag: 'wx', mode: 0o700 });
        renameSync(temporary, path);
    }
    finally {
        rmSync(temporary, { force: true });
    }
    return path;
}
/** Owner-side health check for /api/status: heals a removed launcher in place. */
export function ensureBrowserLauncher(runtimePath) {
    const launcher = inspectBrowserLauncher(runtimePath);
    if (!launcher.code) {
        return true;
    }
    if (!launcher.repairable) {
        return false;
    }
    try {
        republishBrowserLauncher(runtimePath);
        return true;
    }
    catch {
        return false;
    }
}
export function resolveBrowserUse(env, launcherDirectory) {
    for (const directory of (env.PATH || '').split(delimiter)) {
        if (!isAbsolute(directory) || directory === launcherDirectory)
            continue;
        const executable = join(directory, 'browser-use');
        try {
            accessSync(executable, constants.X_OK);
            if (readFileSync(executable).subarray(0, 1024).includes('disclaude-browser-launcher'))
                continue;
            return executable; // Keep venv symlinks; the CLI's shebang selects Python.
        }
        catch { /* Continue PATH resolution. */ }
    }
    throw new Error('browser-use CLI is not installed on the Disclaude service PATH; install the upstream CLI and restart Disclaude');
}
export function readBrowserRuntime(path) {
    let runtime;
    try {
        runtime = JSON.parse(readFileSync(path, 'utf8'));
    }
    catch (error) {
        throw new Error(`Browser runtime is unavailable: ${error.message}`);
    }
    if (runtime?.version !== 1 || !runtimeOwnerIsLive(runtime, path) || typeof runtime.instance !== 'string' ||
        !isAbsolute(runtime.executable || '') || !isAbsolute(runtime.directory || '') || !runtime.browserEnv) {
        throw new Error('Browser runtime is unavailable; start or restart Disclaude');
    }
    return runtime;
}
export function browserStatus(path) {
    const runtime = readBrowserRuntime(path);
    const fd = openCommandLock(join(runtime.directory, 'command.lock'));
    try {
        // A drifted command.lock object must not read as idle while its holder runs.
        const busy = !tryCommandLock(fd) || Boolean(driftedCommandHolder(runtime.directory, fd));
        const diagnosticPath = join(runtime.directory, 'last-diagnostic.json');
        let lastDiagnostic;
        try {
            lastDiagnostic = JSON.parse(readFileSync(diagnosticPath, 'utf8'));
        }
        catch { /* No diagnostic has been recorded. */ }
        return { state: busy ? 'busy' : existsSync(outcomeMarkerPath(runtime.directory)) ? 'interrupted' : 'idle',
            pid: runtime.pid, executable: runtime.executable, ...(lastDiagnostic ? { lastDiagnostic } : {}) };
    }
    finally {
        closeSync(fd);
    }
}
// #5427: --reload stops the upstream daemon, but Chromium can come back as a
// DIFFERENT browser (new id → new identity directory), leaving the manifest
// pinned to a dead websocket. Re-run discovery after a successful reload and,
// when the websocket changed, migrate the manifest to the new identity under
// the owner lock. The calling invocation holds the OLD identity's command
// lock for its whole run, so old-directory work is serialized by construction;
// only the NEW directory must be idle.
export async function refreshBrowserRuntimeConnection({ env = process.env, fetchImpl = globalThis.fetch, onEvent = () => { }, tolerateDiscoveryFailure = false, } = {}) {
    const path = env.DISCLAUDE_BROWSER_RUNTIME || resolveBrowserRuntimePath(env);
    const runtime = readBrowserRuntime(path);
    // A wrapper invocation inherits only the manifest's browser env (no source
    // BU_CDP_URL/config), so re-check the endpoint the manifest recorded.
    const { endpoint, endpointSource } = hasChromiumCdpConfiguration(env)
        ? resolveCdpConfiguration(env)
        : { endpoint: runtime.browserEnv.BU_CDP_URL, endpointSource: runtime.endpointSource || 'runtime-manifest' };
    let discovered;
    try {
        discovered = await discoverCdp({ endpoint, endpointSource, fetchImpl, env });
    }
    catch (error) {
        if (error.diagnostic)
            onEvent(error.diagnostic);
        // Chromium may legitimately be down right after --reload stopped the
        // daemon; the reload contract (daemon stopped, guard cleared) still holds.
        if (tolerateDiscoveryFailure)
            return runtime;
        throw error;
    }
    const { websocket, browserId } = discovered;
    const changed = websocket.href !== runtime.browserEnv.BU_CDP_WS;
    const identity = createHash('sha256').update(browserId).digest('hex').slice(0, 24);
    const directory = join(`/tmp/disclaude-browser-${process.getuid?.()}`, identity);
    if (changed) {
        privateDirectory(directory);
    }
    let ownership = runtime;
    const ownerFd = openCommandLock(ownerLockPath(path));
    try {
        // #5474: after service.lock inode drift the path lock is acquirable while
        // the owner still lives (its kernel lock sits on the unlinked object).
        // Acquisition proves the owner gone only on the recorded inode; on drift,
        // re-verify with the legacy PID/lstart evidence and heal the manifest to
        // that evidence so --reload auto-recovers what 0.6.6 field ops had to
        // check by hand. No process can re-take the original object through the
        // path, so the kernel-lock proof is gone for good once drift is confirmed.
        if (tryCommandLock(ownerFd)) {
            if (acquiredLockProvesOwnerGone(runtime, path, ownerFd)) {
                throw new Error('Browser runtime owner is not live; start or restart Disclaude');
            }
            const healed = { ...runtime, ownerLockInode: null };
            const healing = `${path}.${runtime.instance}.heal.tmp`;
            try {
                writeFileSync(healing, JSON.stringify(healed), { flag: 'wx', mode: 0o600 });
                renameSync(healing, path);
            }
            finally {
                rmSync(healing, { force: true });
            }
            ownership = healed;
            onEvent({ type: 'browser-owner-evidence-refreshed', recordedInode: runtime.ownerLockInode ?? null });
        }
        if (!changed) {
            return ownership;
        } // Connection is still current.
        const fd = openCommandLock(join(directory, 'command.lock'));
        try {
            if (!tryCommandLock(fd) || driftedCommandHolder(directory, fd))
                throw new Error(`Browser commands are busy in ${directory}; retry --reload when idle`);
        }
        finally {
            closeSync(fd);
        }
        if (JSON.parse(readFileSync(path, 'utf8')).instance !== runtime.instance) {
            throw new Error('Browser service restarted during the refresh; retry the invocation');
        }
        const migrated = { ...ownership, directory, browserEnv: { ...ownership.browserEnv,
                BU_CDP_WS: websocket.href, BU_NAME: `disclaude-${identity}`,
                BH_RUNTIME_DIR: directory, BH_TMP_DIR: directory, BH_HOME: directory } };
        const temporary = `${path}.${runtime.instance}.refresh.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify(migrated), { flag: 'wx', mode: 0o600 });
            renameSync(temporary, path);
        }
        finally {
            rmSync(temporary, { force: true });
        }
        onEvent({ type: 'browser-connection-refreshed', from: runtime.browserEnv.BU_CDP_WS, to: websocket.href });
        return migrated;
    }
    finally {
        closeSync(ownerFd);
    }
}
// #5601: classify WHY the manifest is unusable instead of reporting a bare
// "missing". A stale (dead owner) or corrupt manifest must keep its identity.
function classifyRuntimeFailure(path, error) {
    let raw;
    try {
        raw = readFileSync(path, 'utf8');
    }
    catch (readError) {
        if (readError?.code === 'ENOENT')
            return { code: 'missing',
                detail: `runtime manifest does not exist at ${path}: no Disclaude service has published browser coordination for this configuration`,
                remedy: 'Start or restart the Disclaude service with a Chromium CDP endpoint configured (installed chromium-cdp.json or BU_CDP_URL); it publishes the manifest at startup' };
        return { code: 'unreadable', detail: `runtime manifest at ${path} cannot be read: ${readError.message}`,
            remedy: 'Fix the manifest file permissions or ownership, then restart the Disclaude service' };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return { code: 'corrupt', detail: `runtime manifest at ${path} is not valid JSON (truncated or replaced)`,
            remedy: 'Restart the Disclaude service to rewrite the manifest, or remove the broken file first if the service is not running' };
    }
    if (parsed && Number.isSafeInteger(parsed.pid) && !processExists(parsed.pid)) {
        return { code: 'stale', detail: `runtime manifest at ${path} is stale: the owning Disclaude service (pid ${parsed.pid}) is no longer running`,
            remedy: 'Start or restart the Disclaude service to re-publish browser coordination' };
    }
    return { code: 'invalid', detail: `runtime manifest at ${path} is not usable: ${error.message}`,
        remedy: 'Start or restart the Disclaude service to re-publish browser coordination' };
}
// #5601: one diagnosis source for `disclaude browser status --json` and the
// skill launcher failure path. Endpoint sources normalize to runtime.json
// (live manifest), env (BU_CDP_URL), container (installed chromium-cdp.json)
// or none; lastError keeps the real failure cause, never a bare ENOENT.
// #5805: the diagnosis also covers bin/browser-use, the one artifact run.sh
// needs that the manifest does not vouch for. A removed launcher is re-published
// once the owner is verified live; anything else is reported as unavailable.
export function diagnoseBrowserRuntime(env = process.env) {
    const runtimePath = env.DISCLAUDE_BROWSER_RUNTIME || resolveBrowserRuntimePath(env);
    const notes = [];
    if (Object.hasOwn(env, 'BU_CDP_URL') && !String(env.BU_CDP_URL ?? '').trim()) {
        notes.push('BU_CDP_URL is set but empty; it is treated as unset');
    }
    let endpoint = null, endpointSource = 'none', endpointError;
    try {
        const resolved = resolveCdpConfiguration(env);
        endpoint = resolved.endpoint;
        endpointSource = resolved.endpointSource === 'BU_CDP_URL' ? 'env' : 'container';
    }
    catch (error) {
        endpointError = error.message;
    }
    let status;
    try {
        status = browserStatus(runtimePath);
    }
    catch (error) {
        const failure = classifyRuntimeFailure(runtimePath, error);
        const parts = [failure.detail];
        if (endpointError)
            parts.push(endpointError);
        let { remedy } = failure;
        if (/chromium cdp configuration/i.test(endpointError || '')) {
            remedy = 'Repair or regenerate the installed chromium-cdp.json (or remove it to fall back to BU_CDP_URL), then restart the Disclaude service';
        }
        return { available: false, state: 'unavailable', runtimePath, endpoint, endpointSource,
            lastError: [...parts, ...notes].join('; '), remedy, ...(notes.length ? { notes } : {}) };
    }
    const runtime = readBrowserRuntime(runtimePath);
    const manifestEndpoint = { endpoint: runtime.browserEnv.BU_CDP_URL || endpoint, endpointSource: 'runtime.json' };
    const launcher = inspectBrowserLauncher(runtimePath);
    if (launcher.code && !launcher.repairable) {
        return { available: false, state: 'unavailable', runtimePath, ...manifestEndpoint,
            lastError: [launcher.detail, ...notes].join('; '),
            remedy: `Remove or repair ${launcher.path}, then restart the Disclaude service to re-publish the launcher`,
            ...(notes.length ? { notes } : {}) };
    }
    if (launcher.code) {
        try {
            republishBrowserLauncher(runtimePath);
            notes.push(`${launcher.detail}; re-published in place`);
        }
        catch (error) {
            return { available: false, state: 'unavailable', runtimePath, ...manifestEndpoint,
                lastError: [`${launcher.detail}: re-publishing it failed (${error.message})`, ...notes].join('; '),
                remedy: 'Restart the Disclaude service to re-publish the launcher', ...(notes.length ? { notes } : {}) };
        }
    }
    return { available: true, ...status, runtimePath, ...manifestEndpoint,
        lastError: null, remedy: null, ...(notes.length ? { notes } : {}) };
}
export async function prepareBrowserCommands({ env = process.env, fetchImpl = globalThis.fetch, onEvent = /** @type {(record: Record<string, unknown>) => void} */ (() => { }), } = {}) {
    const path = resolveBrowserRuntimePath(env);
    const bin = join(dirname(path), 'bin');
    const executable = resolveBrowserUse(env, bin);
    const { endpoint, endpointSource } = resolveCdpConfiguration(env);
    let discovered;
    try {
        discovered = await discoverCdp({ endpoint, endpointSource, fetchImpl, env });
    }
    catch (error) {
        if (error.diagnostic)
            onEvent(error.diagnostic);
        throw error;
    }
    const { websocket, browserId } = discovered;
    // One browser ID shares a lock across projects, configurations and URL aliases.
    // A short local root also accommodates upstream's Unix socket path limit.
    const identity = createHash('sha256').update(browserId).digest('hex').slice(0, 24);
    const root = `/tmp/disclaude-browser-${process.getuid?.()}`;
    const directory = join(root, identity);
    privateDirectory(root);
    privateDirectory(directory);
    privateDirectory(dirname(path));
    privateDirectory(bin);
    const ownerFd = openCommandLock(ownerLockPath(path));
    try {
        const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
        // #5474: after service.lock inode drift the path lock is acquirable while
        // the previous owner still lives. Acquisition alone must not hand a live
        // owner's commands to a second service; a dead or PID-reused owner still
        // fails the drift-aware evidence and remains reclaimable.
        const acquired = tryCommandLock(ownerFd);
        const previousOwnerLive = !acquired || Boolean(previous && (previous.ownerLock === 1
            ? !acquiredLockProvesOwnerGone(previous, path, ownerFd)
            : legacyOwnerIsLive(previous, path)));
        if (previousOwnerLive) {
            throw new Error(`Browser commands already belong to service ${previous?.pid || 'another process'}`);
        }
        const fd = openCommandLock(join(directory, 'command.lock'));
        try {
            tryCommandLock(fd);
        }
        finally {
            closeSync(fd);
        }
        const runtime = { version: 1, ownerLock: 1, ownerLockInode: fstatSync(ownerFd).ino, pid: process.pid, instance: randomUUID(), executable, directory, endpointSource,
            path: env.PATH, browserEnv: { BU_CDP_WS: websocket.href, BU_CDP_URL: endpoint,
                BU_NAME: `disclaude-${identity}`, BU_AUTOSPAWN: '0', BH_RUNTIME_DIR: directory, BH_TMP_DIR: directory,
                BH_HOME: directory,
                ANONYMIZED_TELEMETRY: 'false' } };
        const launcher = launcherPath(path);
        writeFileSync(launcher, launcherContent(), { mode: 0o700 });
        const temporary = `${path}.${runtime.instance}.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify(runtime), { flag: 'wx', mode: 0o600 });
            renameSync(temporary, path);
        }
        finally {
            rmSync(temporary, { force: true });
        }
        onEvent({ type: 'browser-cli-selected', executable });
        let stopped = false;
        return { pid: process.pid,
            // #5805: a removed launcher is re-published here (owner holds the lock)
            // so /api/status both reflects and heals it; a foreign one stays unavailable.
            get unavailable() { try {
                return browserStatus(path).state === 'interrupted' || !ensureBrowserLauncher(path);
            }
            catch {
                return true;
            } },
            async stop() {
                if (stopped)
                    return;
                stopped = true;
                // Keep shared lock inodes and upstream daemon/Chromium. Active wrappers
                // observe manifest withdrawal and cancel their own CLI command.
                try {
                    if (existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).instance === runtime.instance) {
                        rmSync(path);
                        rmSync(launcher, { force: true });
                    }
                }
                finally {
                    closeSync(ownerFd);
                }
            },
        };
    }
    catch (error) {
        closeSync(ownerFd);
        throw error;
    }
}
