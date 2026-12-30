/**
 * `disclaude harness doctor` (Issue #5169): verify each harness runtime is
 * discoverable exactly the way the service resolves it at query time.
 *
 * Checks never read or write credentials — harnesses that own their
 * authentication (codex OAuth, standalone claude login) only get an explicit
 * next-step instruction, because verifying a session would mean touching the
 * very secrets this CLI promises to leave alone.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { harnessCatalog, CLAUDE_AGENT_SDK_PACKAGE, nodeSatisfiesPi, PI_MIN_NODE, PI_RUNTIME_PACKAGES, resolveHarnessVersion, } from './registry.js';
import { bundledClaudeRuntime, findOnPath, npmGlobalPackages, resolveNodeModules, } from './detect.js';
import { AGY_MIN_VERSION, AGY_PINNED_VERSION, agyChildEnv, agyIsolatedHome, agyManagedBinary, agyManagedDir, agyVersionAtLeast, findAgyBinary, hasAgyLogin, parseAgyVersionOutput, probeAgyModels, probeAgyUsage, readAgyVersionFile, } from './agy.js';
function checkPathCli(id, binary, found) {
    if (found) {
        return {
            name: 'cli-on-path',
            status: 'pass',
            detail: `\`${binary}\` is discoverable on PATH at ${found}; the service spawns \`${binary}\` by name for this harness`,
        };
    }
    return {
        name: 'cli-on-path',
        status: 'fail',
        detail: `\`${binary}\` is not discoverable on PATH; the service spawns \`${binary}\` by name for this harness`,
        hint: `Preview with \`disclaude harness install ${id} --dry-run\`, then install without --dry-run and re-run this doctor.`,
    };
}
/** Doctor one harness; probes are offline and side-effect free. */
export async function doctorHarness(id, options) {
    const entry = harnessCatalog(id);
    const checks = [];
    const nodeVersion = options.nodeVersion ?? process.version;
    if (id === 'claude') {
        const bundled = bundledClaudeRuntime(options.coreDir);
        checks.push(bundled.resolvable
            ? {
                name: 'bundled-sdk-runtime',
                status: 'pass',
                detail: `${CLAUDE_AGENT_SDK_PACKAGE}${bundled.sdkVersion ? ` ${bundled.sdkVersion}` : ''} resolves from ${options.coreDir}` +
                    `${bundled.claudeCodeVersion ? ` and bundles Claude Code ${bundled.claudeCodeVersion}` : ''}; the service spawns this bundled CLI`,
            }
            : {
                name: 'bundled-sdk-runtime',
                status: 'fail',
                detail: `${CLAUDE_AGENT_SDK_PACKAGE} does not resolve from ${options.coreDir}; the claude harness cannot start`,
                hint: 'Reinstall this disclaude distribution; the runtime ships as its pinned dependency, not as a separate download.',
            });
        const cli = findOnPath('claude', options.env);
        checks.push({
            name: 'standalone-cli',
            status: 'info',
            detail: cli
                ? `\`claude\` is on PATH at ${cli} (standalone CLI for interactive use; the service itself uses the bundled runtime)`
                : '`claude` is not on PATH. That is optional for the service (it uses the bundled runtime); install it for interactive use with `disclaude harness install claude`.',
        });
    }
    else if (id === 'pi') {
        const satisfies = nodeSatisfiesPi(nodeVersion);
        checks.push({
            name: 'node-version',
            status: satisfies ? 'pass' : 'fail',
            detail: satisfies
                ? `Node ${nodeVersion} satisfies the pi minimum (>= ${PI_MIN_NODE.join('.')})`
                : `Node ${nodeVersion} is below the pi minimum (>= ${PI_MIN_NODE.join('.')})`,
            hint: satisfies
                ? undefined
                : 'Upgrade Node before installing or running the pi runtime (docs/pi-backend.md).',
        });
        const expected = resolveHarnessVersion('pi', { env: options.env });
        const resolved = resolveNodeModules(options.coreDir, PI_RUNTIME_PACKAGES);
        const missing = PI_RUNTIME_PACKAGES.filter((name) => !resolved[name]?.resolved);
        const mismatched = PI_RUNTIME_PACKAGES.filter((name) => resolved[name]?.resolved && resolved[name].version !== expected.value);
        if (missing.length === 0 && mismatched.length === 0) {
            checks.push({
                name: 'runtime-packages',
                status: 'pass',
                detail: PI_RUNTIME_PACKAGES.map((name) => `${name}@${resolved[name]?.version} resolves from ${options.coreDir}`).join('; '),
            });
        }
        else if (missing.length > 0) {
            checks.push({
                name: 'runtime-packages',
                status: 'fail',
                detail: `${missing.join(', ')} ${missing.length === 1 ? 'does' : 'do'} not resolve from ${options.coreDir} (production Node module resolution)`,
                hint: piInstallHint(options, expected.value),
            });
        }
        else {
            checks.push({
                name: 'runtime-packages',
                status: 'warn',
                detail: PI_RUNTIME_PACKAGES.map((name) => `${name}@${resolved[name]?.version ?? '?'} resolves (expected ${expected.value})`).join('; '),
                hint: 'The resolvable version differs from the repo pin: discoverable but unvalidated. Reinstall with `disclaude harness install pi` to pin the expected version.',
            });
        }
    }
    else if (id === 'agy') {
        // agy: managed copy (or explicit/PATH binary) + isolated-home login +
        // models/usage probes. Token contents are never read; existence only.
        const home = agyIsolatedHome(options.env);
        const managedBinary = agyManagedBinary(agyManagedDir(options.env));
        const binary = findAgyBinary(options.env);
        const agyEnv = agyChildEnv(options.env, home);
        if (!binary) {
            checks.push({
                name: 'agy-binary',
                status: 'fail',
                detail: `no managed agy copy at ${managedBinary} and \`agy\` is not on PATH`,
                hint: 'Run `disclaude harness install agy` (downloads and sha512-verifies Google\'s current release into the managed directory).',
            });
        }
        else {
            const recorded = readAgyVersionFile(binary);
            checks.push({
                name: 'agy-binary',
                status: 'pass',
                detail: `${binary}${recorded ? ` (recorded version ${recorded})` : ''}; managed copy: ${managedBinary === binary ? 'yes' : 'no'}`,
            });
            let actualVersion = recorded;
            let versionDetail;
            try {
                const probe = await options.runner.run(binary, ['--version'], { timeoutMs: 15_000, env: agyEnv });
                const parsed = parseAgyVersionOutput(`${probe.stdout}\n${probe.stderr}`);
                if (probe.code === 0 && parsed) {
                    actualVersion = parsed;
                    versionDetail = `agy ${parsed}`;
                }
                else {
                    versionDetail = (probe.stderr || probe.stdout).trim().slice(-200) || `exited with ${probe.code}`;
                }
            }
            catch (error) {
                versionDetail = error instanceof Error ? error.message : String(error);
            }
            if (!actualVersion) {
                checks.push({
                    name: 'agy-version',
                    status: 'fail',
                    detail: `couldn't read the agy version (${versionDetail})`,
                    hint: 'The binary may be wrong or broken; reinstall with `disclaude harness install agy --yes`.',
                });
            }
            else if (!agyVersionAtLeast(actualVersion, AGY_MIN_VERSION)) {
                checks.push({
                    name: 'agy-version',
                    status: 'fail',
                    detail: `agy ${actualVersion} is older than the supported minimum ${AGY_MIN_VERSION}`,
                    hint: 'Run `disclaude harness install agy --yes` to move to the manifest version.',
                });
            }
            else {
                checks.push({
                    name: 'agy-version',
                    status: 'pass',
                    detail: `${versionDetail} (minimum ${AGY_MIN_VERSION}; validated pin ${AGY_PINNED_VERSION})`,
                });
            }
        }
        const loggedIn = hasAgyLogin(home);
        checks.push(loggedIn
            ? {
                name: 'login',
                status: 'pass',
                detail: `agy sign-in token file exists in the isolated HOME ${home} (contents never read by disclaude)`,
            }
            : {
                name: 'login',
                status: 'fail',
                detail: `no agy sign-in token in the isolated HOME ${home}`,
                hint: 'Run `disclaude harness login agy` once; agy stores its own token file inside that isolated HOME.',
            });
        if (binary) {
            const models = await probeAgyModels(options.runner, binary, agyEnv);
            checks.push(models.ok
                ? {
                    name: 'models',
                    status: models.models.length > 0 ? 'pass' : 'warn',
                    detail: models.models.length > 0
                        ? `agy models: ${models.models.join(', ')}`
                        : 'agy models exited 0 but listed no models (check the signed-in account eligibility)',
                }
                : {
                    name: 'models',
                    status: 'fail',
                    detail: `agy models failed: ${models.error}`,
                    hint: loggedIn
                        ? 'Check network reachability and the account eligibility; `agy models` is the login health check.'
                        : 'Sign in first with `disclaude harness login agy`.',
                });
            const usage = await probeAgyUsage(options.runner, binary, agyEnv);
            checks.push(usage.ok
                ? {
                    name: 'usage',
                    status: 'pass',
                    detail: usage.windows.length > 0
                        ? `agy usage: ${usage.windows
                            .map((window) => `${window.name}${window.used !== undefined ? ` used ${window.used}` : ''}${window.limit !== undefined ? `/${window.limit}` : ''}${window.resetsAt ? ` resets ${window.resetsAt}` : ''}`)
                            .join('; ')}`
                        : 'agy usage --output-format json succeeded (no quota windows in report)',
                }
                : {
                    name: 'usage',
                    status: 'warn',
                    detail: `agy usage couldn't be read: ${usage.error}`,
                    hint: 'Quota reads can be slow or fail transiently; sign-in and models still determine whether the harness is usable.',
                });
        }
    }
    else {
        // codex / dsh: the PATH CLI is the service's spawn target and is required.
        const [binary] = entry.binaries;
        checks.push(checkPathCli(id, binary, findOnPath(binary, options.env)));
        const globals = await npmGlobalPackages(options.runner);
        const installed = globals[entry.packages[0]];
        const expected = resolveHarnessVersion(id, { env: options.env });
        checks.push({
            name: 'npm-global-package',
            status: 'info',
            detail: installed
                ? `${entry.packages[0]}@${installed} in the npm global prefix (repo pin: ${expected.value}, ${expected.source})`
                : `${entry.packages[0]} is not in the npm global prefix (repo pin: ${expected.value}, ${expected.source})`,
        });
    }
    checks.push({ name: 'auth', status: 'info', detail: entry.auth.nextStep });
    return { harness: id, ok: !checks.some((check) => check.status === 'fail'), checks };
}
function piInstallHint(options, version) {
    const specs = PI_RUNTIME_PACKAGES.map((name) => `${name}@${version}`).join(' ');
    if (existsSync(join(options.installRoot, 'pnpm-workspace.yaml'))) {
        return `Source worktree: run \`disclaude harness install pi\` or \`corepack pnpm --filter @disclaude/core add --save-optional --save-exact ${specs}\` (docs/pi-backend.md).`;
    }
    return `Run \`disclaude harness install pi\` (installs ${specs} into this install's node_modules).`;
}
