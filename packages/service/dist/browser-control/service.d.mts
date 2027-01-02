export function hasChromiumCdpConfiguration(env?: NodeJS.ProcessEnv): boolean;
export function processExists(pid: any): boolean;
export function driftedCommandHolder(directory: any, fd: any): any;
export function resolveCdpEndpoint(env: any): string;
export function resolveCdpConfiguration(env: any): {
    endpoint: string;
    endpointSource: string;
};
/** Why the launcher run.sh execs is unusable; code null = healthy. `repairable` = safe to re-publish. */
export function inspectBrowserLauncher(runtimePath: any): {
    code: string;
    detail: string;
    path: string;
    repairable: boolean;
} | {
    path: string;
    code: null;
    repairable: boolean;
    detail: null;
};
/** Atomic, idempotent re-publish of the launcher; only after the owner is verified live. Throws when it cannot. */
export function republishBrowserLauncher(runtimePath: any): string;
/** Owner-side health check for /api/status: heals a removed launcher in place. */
export function ensureBrowserLauncher(runtimePath: any): boolean;
export function resolveBrowserUse(env: any, launcherDirectory: any): string;
export function readBrowserRuntime(path: any): any;
export function browserStatus(path: any): {
    lastDiagnostic?: any;
    state: string;
    pid: any;
    executable: any;
};
export function refreshBrowserRuntimeConnection({ env, fetchImpl, onEvent, tolerateDiscoveryFailure, }?: {
    env?: NodeJS.ProcessEnv | undefined;
    fetchImpl?: typeof fetch | undefined;
    onEvent?: (() => void) | undefined;
    tolerateDiscoveryFailure?: boolean | undefined;
}): Promise<any>;
export function diagnoseBrowserRuntime(env?: NodeJS.ProcessEnv): {
    notes?: string[] | undefined;
    lastError: string;
    remedy: string;
    endpoint: any;
    endpointSource: string;
    available: boolean;
    state: string;
    runtimePath: string;
} | {
    notes?: string[] | undefined;
    lastError: null;
    remedy: null;
    endpoint: any;
    endpointSource: string;
    runtimePath: string;
    lastDiagnostic?: any;
    state: string;
    pid: any;
    executable: any;
    available: boolean;
};
export function prepareBrowserCommands({ env, fetchImpl, onEvent, }?: {
    env?: NodeJS.ProcessEnv | undefined;
    fetchImpl?: typeof fetch | undefined;
    onEvent?: ((record: Record<string, unknown>) => void) | undefined;
}): Promise<{
    pid: number;
    readonly unavailable: boolean;
    stop(): Promise<void>;
}>;
//# sourceMappingURL=service.d.mts.map