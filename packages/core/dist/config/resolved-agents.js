import { validateAgentRuntimes } from './agent-runtime.js';
import { isReasoningEffort } from './codex-settings.js';
import { apiCredentialEnvName, credentialEnvName } from './env-reference.js';
import { modelSecretReferences, secretConfigurationErrors, resolveLlmEnvironment, hasUrlCredential } from './secret-references.js';
const CONFIG_KEYS = new Set([
    'workspace',
    'agents',
    'defaultHarness',
    'llms',
    'channels',
    'logging',
    'tools',
    'messaging',
    'sessionRestore',
    'env',
    'projectTemplates',
    '_source',
    '_fromFile',
]);
const BACKENDS = new Set(['claude', 'pi', 'codex', 'dsh', 'miniswe', 'agy']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Bare Claude Code model aliases (Issue #5679). Claude resolves these to its
 * current catalog ID before the wire; DSH/Pi/Codex send `model` verbatim, so a
 * shared binding must pin the wire model and keep the alias out of `model`.
 */
const BARE_CLAUDE_ALIAS = /^(opus|sonnet|haiku|fable|default)$/i;
/** Native variables Claude Code resolves the opus/sonnet/haiku tiers through. */
const CLAUDE_TIER_ENV = {
    opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
};
const mapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * Default tier environment for a Claude runtime (review 2026-11-06): each
 * opus/sonnet/haiku tier uses `claude.modelMapping.<tier>`, falling back to the
 * provider `defaultModel` — so configuring only one model points all three
 * tiers at it. Explicit `claude.env` entries keep precedence; a tier both
 * forms would set is rejected during validation instead.
 */
function claudeTierEnvironment(claude, defaultModel) {
    const tiers = {};
    for (const tier of Object.keys(CLAUDE_TIER_ENV)) {
        if (claude?.env?.[CLAUDE_TIER_ENV[tier]] !== undefined) {
            continue;
        }
        const configured = claude?.modelMapping?.[tier];
        const model = (typeof configured === 'string' ? configured.trim() : '') || defaultModel;
        if (model) {
            tiers[CLAUDE_TIER_ENV[tier]] = model;
        }
    }
    return Object.keys(tiers).length ? tiers : undefined;
}
export function resolveConfiguredAgents(config) {
    const errors = secretConfigurationErrors(config);
    for (const key of Object.keys(config)) {
        if (!CONFIG_KEYS.has(key)) {
            errors.push(`Unsupported configuration section ${key}; use agents, llms and channels (see docs/agent-configuration.md)`);
        }
    }
    if (config.env !== undefined &&
        (!mapping(config.env) ||
            Object.entries(config.env).some(([key, value]) => !ENV_NAME.test(key) || typeof value !== 'string'))) {
        errors.push('env must map variable names to strings');
    }
    // Top-level default harness binding (r4 review 5948908832): names the
    // agents entry used when a chat declares no runtime. Selection semantics
    // arrive with the agents key-domain switch; the reference is validated now
    // so the key cannot silently rot — including on the empty-config early
    // return below, where a dangling defaultHarness is the only defect.
    if (config.defaultHarness !== undefined) {
        if (typeof config.defaultHarness !== 'string' || !config.defaultHarness.trim()) {
            errors.push('defaultHarness must be a non-empty string when set');
        }
        else if (!Object.hasOwn(config.agents ?? {}, config.defaultHarness)) {
            errors.push('defaultHarness must reference a defined agents entry');
        }
    }
    if (config.agents === undefined && config.llms === undefined) {
        return errors.length ? { ok: false, errors } : { ok: true, presets: {} };
    }
    if (!mapping(config.agents) || !Object.keys(config.agents).length) {
        errors.push('agents must be a non-empty map of named runtimes');
    }
    if (!mapping(config.llms) || !Object.keys(config.llms).length) {
        errors.push('llms must be a non-empty map of named models');
    }
    if (errors.length) {
        return { ok: false, errors };
    }
    const llms = config.llms;
    const credentialEnvKeys = modelSecretReferences(config);
    for (const [name, raw] of Object.entries(llms)) {
        const field = `llms.${name}`;
        if (!mapping(raw)) {
            errors.push(`${field} must be a mapping`);
            continue;
        }
        for (const key of Object.keys(raw)) {
            if (key === 'behavesAs') {
                errors.push(`${field}.behavesAs was removed (Issue #5422); configure the three tiers under agents.<name>.claude.modelMapping`);
            }
            else if (key === 'modelOverrides') {
                errors.push(`${field}.modelOverrides was removed (Issue #5422); configure the three tiers under agents.<name>.claude.modelMapping`);
            }
            else if (key === 'model') {
                errors.push(`${field}.model has been renamed to ${field}.defaultModel; agents can use any model of this provider and defaultModel only sets the default`);
            }
            else if (!['via', 'defaultModel', 'reasoningEffort', 'maxConcurrentSessions', 'api', 'env'].includes(key)) {
                errors.push(`${field}.${key} is unsupported`);
            }
        }
        const llm = raw;
        if (llm.via !== undefined && !['chatgpt', 'api'].includes(llm.via)) {
            errors.push(`${field}.via must be chatgpt or api`);
        }
        // Issue #5338: the access method is declared, never inferred from a
        // missing credential. chatgpt = the Codex-managed ChatGPT login, so an
        // api block contradicts it; api = a compatible API connection, so the
        // api block is mandatory.
        if (llm.via === 'chatgpt' && llm.api !== undefined) {
            errors.push(`${field}.via chatgpt uses the Codex-managed ChatGPT login and subscription; remove ${field}.api or declare via: api`);
        }
        if (llm.via === 'api' && llm.api === undefined) {
            errors.push(`${field}.via api requires ${field}.api with protocol, baseUrl and credential reference; a missing credential is never treated as chatgpt`);
        }
        if (llm.defaultModel !== undefined && (typeof llm.defaultModel !== 'string' || !llm.defaultModel.trim())) {
            errors.push(`${field}.defaultModel must be a non-empty string when set`);
        }
        if (llm.reasoningEffort !== undefined && !isReasoningEffort(llm.reasoningEffort)) {
            errors.push(`${field}.reasoningEffort is invalid`);
        }
        if (llm.maxConcurrentSessions !== undefined &&
            (!Number.isSafeInteger(llm.maxConcurrentSessions) || llm.maxConcurrentSessions <= 0)) {
            errors.push(`${field}.maxConcurrentSessions must be a positive integer`);
        }
        if (llm.env !== undefined &&
            (!mapping(llm.env) ||
                Object.entries(llm.env).some(([key, value]) => !ENV_NAME.test(key) || typeof value !== 'string'))) {
            errors.push(`${field}.env must map environment variable names to strings`);
        }
        for (const key of Object.keys(llm.env ?? {})) {
            if (/^ANTHROPIC_DEFAULT_(OPUS|SONNET|HAIKU)_MODEL$/.test(key)) {
                errors.push(`${field}.env.${key} has moved to agents.<name>.claude.modelMapping or agents.<name>.claude.env.${key}`);
            }
        }
        if (llm.api !== undefined) {
            if (!mapping(llm.api)) {
                errors.push(`${field}.api must be a mapping`);
                continue;
            }
            for (const key of Object.keys(llm.api)) {
                if (!['protocol', 'baseUrl', 'apiKey'].includes(key)) {
                    errors.push(`${field}.api.${key} is unsupported`);
                }
            }
            if (!['anthropic', 'openai'].includes(llm.api.protocol)) {
                errors.push(`${field}.api.protocol must be anthropic or openai`);
            }
            if (llm.api.baseUrl !== undefined) {
                try {
                    const url = new URL(llm.api.baseUrl);
                    if (typeof llm.api.baseUrl !== 'string' ||
                        !['http:', 'https:'].includes(url.protocol) ||
                        url.username ||
                        url.password || url.hash || hasUrlCredential(llm.api.baseUrl)) {
                        throw new Error('invalid endpoint');
                    }
                }
                catch {
                    errors.push(`${field}.api.baseUrl must be an HTTP(S) URL without credentials`);
                }
            }
            const keyEnv = apiCredentialEnvName(llm.api);
            if (!keyEnv) {
                errors.push(`${field}.api.apiKey must be an environment reference ($VARIABLE or \u0024{VARIABLE})`);
            }
            else {
                credentialEnvKeys.add(keyEnv);
            }
        }
    }
    if (errors.length) {
        return { ok: false, errors };
    }
    const presets = {};
    // Issue #5679: backends referencing each binding, for cross-harness checks.
    const backendsByLlm = new Map();
    // Bindings pinning their own model (r4 schema step); their validation errors
    // must not be rewritten onto llms.<llm>.defaultModel below.
    const explicitModels = new Set();
    for (const [name, raw] of Object.entries(config.agents)) {
        const field = `agents.${name}`;
        if (!mapping(raw)) {
            errors.push(`${field} must be a mapping`);
            continue;
        }
        const agent = raw;
        const allowed = new Set([
            'llm',
            'model',
            'default',
            'mode',
            'dshHome',
            'permissionMode',
            'fullAccess',
            'codexSandbox',
            'codexNetworkAccess',
            'codex',
            'miniswe',
            'agy',
            'maxConcurrentTasks',
            'enableAgentTeams',
            'autoCompactWindow',
            'sdkTimeoutMs',
            'progressHeartbeat',
            'claude',
        ]);
        for (const key of Object.keys(raw)) {
            if (!allowed.has(key)) {
                errors.push(key === 'deepseek' || key === 'dsh'
                    ? `${field}.${key} is unsupported; keep mode and dshHome on the agent and move protocol, baseUrl and credential reference to llms.${agent.llm}.api`
                    : `${field}.${key} is unsupported; models and API connections belong in llms`);
            }
        }
        if (!BACKENDS.has(name)) {
            errors.push(name === 'deepseek'
                ? `${field} is unsupported; deepseek runs under the dsh key`
                : `${field} is unsupported; agents keys must be claude, pi, codex, dsh, miniswe or agy`);
        }
        if (typeof agent.llm !== 'string' || !Object.hasOwn(llms, agent.llm)) {
            errors.push(`${field}.llm must reference a defined llms entry`);
            continue;
        }
        const referenced = backendsByLlm.get(agent.llm) ?? new Set();
        referenced.add(name);
        backendsByLlm.set(agent.llm, referenced);
        if (agent.model !== undefined) {
            explicitModels.add(name);
        }
        for (const key of [
            'fullAccess',
            'codexNetworkAccess',
            'enableAgentTeams',
            'default',
        ]) {
            if (agent[key] !== undefined && typeof agent[key] !== 'boolean') {
                errors.push(`${field}.${key} must be a boolean`);
            }
        }
        for (const key of ['autoCompactWindow', 'sdkTimeoutMs']) {
            if (agent[key] !== undefined &&
                !(key === 'autoCompactWindow' && agent[key] === 'auto') &&
                (!Number.isInteger(agent[key]) || agent[key] < 0)) {
                errors.push(`${field}.${key} must be a non-negative integer${key === 'autoCompactWindow' ? ' or auto' : ''}`);
            }
        }
        // Issue #5762 (T-120): heartbeat brief switch — only `detail`, only the three values.
        const heartbeat = agent.progressHeartbeat;
        if (heartbeat !== undefined && (typeof heartbeat !== 'object' || heartbeat === null || Array.isArray(heartbeat) ||
            Object.keys(heartbeat).some(key => key !== 'detail') ||
            (heartbeat.detail !== undefined && !['off', 'tools', 'labels'].includes(heartbeat.detail)))) {
            errors.push(`${field}.progressHeartbeat.detail must be off, tools or labels`);
        }
        // Per-runtime model pin (r4 review 5948908832 schema step): optional on the
        // binding; resolution falls back to llms.<llm>.defaultModel below.
        if (agent.model !== undefined && (typeof agent.model !== 'string' || !agent.model.trim())) {
            errors.push(`${field}.model must be a non-empty string when set`);
        }
        if (agent.permissionMode !== undefined &&
            !['default', 'bypassPermissions'].includes(agent.permissionMode)) {
            errors.push(`${field}.permissionMode must be default or bypassPermissions`);
        }
        if (agent.codexSandbox !== undefined &&
            !['read-only', 'workspace-write', 'danger-full-access'].includes(agent.codexSandbox)) {
            errors.push(`${field}.codexSandbox is invalid`);
        }
        if (agent.fullAccess && agent.codexSandbox && agent.codexSandbox !== 'danger-full-access') {
            errors.push(`${field}.fullAccess conflicts with codexSandbox`);
        }
        if (agent.codex !== undefined) {
            if (!mapping(agent.codex)) {
                errors.push(`${field}.codex must be a mapping`);
                continue;
            }
            for (const key of Object.keys(agent.codex)) {
                if (!['transport', 'maxActiveSessions', 'maxConcurrentRuns', 'weeklyQuotaAdmission', 'weeklyLimitCooldownMs'].includes(key)) {
                    errors.push(`${field}.codex.${key} is unsupported`);
                }
            }
            if (agent.codex.transport !== undefined &&
                !['exec', 'app-server'].includes(agent.codex.transport)) {
                errors.push(`${field}.codex.transport must be exec or app-server`);
            }
            for (const key of ['maxActiveSessions', 'maxConcurrentRuns']) {
                if (agent.codex[key] !== undefined &&
                    (!Number.isInteger(agent.codex[key]) || agent.codex[key] <= 0)) {
                    errors.push(`${field}.codex.${key} must be a positive integer`);
                }
            }
            // #5607 rework: weekly-quota keys. Admission is a closed enum;
            // the fallback cooldown keeps the positive-integer rule.
            if (agent.codex.weeklyQuotaAdmission !== undefined &&
                !['observe', 'enforce'].includes(agent.codex.weeklyQuotaAdmission)) {
                errors.push(`${field}.codex.weeklyQuotaAdmission must be observe or enforce`);
            }
            if (agent.codex.weeklyLimitCooldownMs !== undefined &&
                (!Number.isInteger(agent.codex.weeklyLimitCooldownMs) || agent.codex.weeklyLimitCooldownMs <= 0)) {
                errors.push(`${field}.codex.weeklyLimitCooldownMs must be a positive integer`);
            }
        }
        if (agent.miniswe !== undefined) {
            if (!mapping(agent.miniswe)) {
                errors.push(`${field}.miniswe must be a mapping`);
            }
            else {
                for (const key of Object.keys(agent.miniswe)) {
                    if (!['binary', 'executionEnvironment', 'timeoutMs'].includes(key)) {
                        errors.push(`${field}.miniswe.${key} is unsupported`);
                    }
                }
                if (agent.miniswe.binary !== undefined &&
                    (typeof agent.miniswe.binary !== 'string' || !agent.miniswe.binary.trim())) {
                    errors.push(`${field}.miniswe.binary must be a non-empty string`);
                }
                if (agent.miniswe.executionEnvironment !== undefined) {
                    if (agent.miniswe.executionEnvironment === 'local') {
                        // The only implemented policy: subprocess in the managed workspace.
                    }
                    else {
                        errors.push(`${field}.miniswe.executionEnvironment must be local; docker and SWE-ReX execution environments are out of scope for this adapter (run those as native mini-swe-agent workflows, #5006)`);
                    }
                }
                if (agent.miniswe.timeoutMs !== undefined &&
                    (!Number.isInteger(agent.miniswe.timeoutMs) || agent.miniswe.timeoutMs < 0)) {
                    errors.push(`${field}.miniswe.timeoutMs must be a non-negative integer`);
                }
            }
            if (name !== 'miniswe') {
                errors.push(`${field}.miniswe requires backend: miniswe`);
            }
        }
        if (agent.agy !== undefined) {
            if (!mapping(agent.agy)) {
                errors.push(`${field}.agy must be a mapping`);
            }
            else {
                const allowedAgy = [
                    'binary',
                    'home',
                    'transport',
                    'mode',
                    'timeoutMs',
                    'idleTimeoutMs',
                    'turnStallMs',
                    'approvalPolicy',
                    'spareCount',
                    'spareTtlMs',
                    'maxParked',
                    'keepConversationMs',
                    'maxConversations',
                    'mcpTools',
                    'seedOversizedReplay',
                ];
                for (const key of Object.keys(agent.agy)) {
                    if (!allowedAgy.includes(key)) {
                        errors.push(`${field}.agy.${key} is unsupported`);
                    }
                }
                for (const key of ['binary', 'home']) {
                    const value = agent.agy[key];
                    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
                        errors.push(`${field}.agy.${key} must be a non-empty string`);
                    }
                }
                if (agent.agy.transport !== undefined && !['auto', 'tui', 'headless'].includes(agent.agy.transport)) {
                    errors.push(`${field}.agy.transport must be auto, tui or headless`);
                }
                if (agent.agy.mode !== undefined && !['auto', 'default'].includes(agent.agy.mode)) {
                    errors.push(`${field}.agy.mode must be auto or default`);
                }
                if (agent.agy.approvalPolicy !== undefined &&
                    !['ask', 'allow', 'deny'].includes(agent.agy.approvalPolicy)) {
                    errors.push(`${field}.agy.approvalPolicy must be ask, allow or deny`);
                }
                if (agent.agy.mcpTools !== undefined && typeof agent.agy.mcpTools !== 'boolean') {
                    errors.push(`${field}.agy.mcpTools must be a boolean`);
                }
                if (agent.agy.seedOversizedReplay !== undefined &&
                    typeof agent.agy.seedOversizedReplay !== 'boolean') {
                    errors.push(`${field}.agy.seedOversizedReplay must be a boolean`);
                }
                for (const key of ['timeoutMs', 'idleTimeoutMs', 'turnStallMs', 'keepConversationMs']) {
                    const value = agent.agy[key];
                    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
                        errors.push(`${field}.agy.${key} must be a non-negative integer`);
                    }
                }
                if (agent.agy.spareCount !== undefined &&
                    (!Number.isInteger(agent.agy.spareCount) || agent.agy.spareCount < 0 || agent.agy.spareCount > 3)) {
                    errors.push(`${field}.agy.spareCount must be an integer between 0 and 3`);
                }
                for (const key of ['spareTtlMs', 'maxParked', 'maxConversations']) {
                    const value = agent.agy[key];
                    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
                        errors.push(`${field}.agy.${key} must be a positive integer`);
                    }
                }
            }
            if (name !== 'agy') {
                errors.push(`${field}.agy requires backend: agy`);
            }
        }
        if (agent.mode !== undefined) {
            if (name !== 'dsh') {
                errors.push(`${field}.mode requires backend: dsh`);
            }
            if (typeof agent.mode !== 'string' || !['minimal', 'standard'].includes(agent.mode)) {
                errors.push(`${field}.mode must be minimal or standard`);
            }
        }
        if (agent.dshHome !== undefined) {
            if (name !== 'dsh') {
                errors.push(`${field}.dshHome requires backend: dsh`);
            }
            if (typeof agent.dshHome !== 'string' || !agent.dshHome.trim()) {
                errors.push(`${field}.dshHome must be a non-empty string`);
            }
        }
        if (agent.claude !== undefined) {
            if (name !== 'claude') {
                errors.push(`${field}.claude requires backend: claude`);
            }
            else if (!mapping(agent.claude)) {
                errors.push(`${field}.claude must be a mapping`);
            }
            else {
                for (const key of Object.keys(agent.claude)) {
                    if (key === 'behavesAs') {
                        errors.push(`${field}.claude.behavesAs was removed (Issue #5422): declare the three tiers under ${field}.claude.modelMapping instead — the tier declaration itself is compiled into the capability-slot mapping`);
                    }
                    else if (key === 'modelOverrides') {
                        errors.push(`${field}.claude.modelOverrides was removed (Issue #5422): declare the three tiers under ${field}.claude.modelMapping instead — the tier declaration itself is compiled into the capability-slot parameter mapping`);
                    }
                    else if (!['modelMapping', 'env'].includes(key)) {
                        errors.push(`${field}.claude.${key} is unsupported`);
                    }
                }
                // Three-tier opus/sonnet/haiku mapping (review 2026-11-06): each tier
                // names a provider model; omitted tiers fall back to the provider
                // defaultModel at resolution time.
                if (agent.claude.modelMapping !== undefined) {
                    if (!mapping(agent.claude.modelMapping)) {
                        errors.push(`${field}.claude.modelMapping must be a mapping of opus, sonnet and haiku model IDs`);
                    }
                    else {
                        const tiers = Object.keys(agent.claude.modelMapping);
                        if (!tiers.length) {
                            errors.push(`${field}.claude.modelMapping must set at least one of opus, sonnet or haiku`);
                        }
                        for (const tier of tiers) {
                            if (!Object.hasOwn(CLAUDE_TIER_ENV, tier)) {
                                errors.push(`${field}.claude.modelMapping.${tier} is unsupported; use opus, sonnet or haiku`);
                                continue;
                            }
                            const model = agent.claude.modelMapping[tier];
                            if (typeof model !== 'string' || !model.trim()) {
                                errors.push(`${field}.claude.modelMapping.${tier} must be a non-empty model ID`);
                            }
                            else if (agent.claude.env?.[CLAUDE_TIER_ENV[tier]] !== undefined) {
                                errors.push(`${field}.claude.modelMapping.${tier} conflicts with ${field}.claude.env.${CLAUDE_TIER_ENV[tier]}; configure the tier in one place`);
                            }
                        }
                    }
                }
                if (agent.claude.env !== undefined && (!mapping(agent.claude.env) ||
                    Object.entries(agent.claude.env).some(([key, value]) => !ENV_NAME.test(key) || typeof value !== 'string'))) {
                    errors.push(`${field}.claude.env must map environment variable names to strings`);
                }
            }
        }
        const llm = llms[agent.llm];
        if (!llm || typeof llm !== 'object') {
            continue;
        }
        if (name === 'claude' && llm.api?.protocol === 'openai') {
            errors.push(`${field}: Claude requires an Anthropic API connection`);
        }
        // reasoningEffort is a provider-level default, not a harness gate
        // (review 2026-11-06): runtimes that cannot apply an effort ignore it.
        // Issue #5338: resolve the declared access method. A declared
        // via: chatgpt binds the Codex-managed ChatGPT login, which only the
        // codex runtime holds; via: api (declared or implied by an api block)
        // carries a compatible API connection that codex may bind too — a codex
        // runtime is NOT rejected for API access, and a missing credential is
        // never silently read as the chatgpt method.
        const llmVia = llm.via ?? (llm.api !== undefined ? 'api' : 'chatgpt');
        if (llm.via === 'chatgpt' && name !== 'codex' && name !== 'agy') {
            errors.push(`${field}: llms.${agent.llm}.via chatgpt requires backend: codex — the ChatGPT login is managed by the Codex CLI`);
        }
        if (name === 'codex' && llmVia === 'api') {
            if (llm.api?.protocol === 'anthropic') {
                errors.push(`${field}: the codex runtime drives OpenAI-protocol (Responses API) endpoints; llms.${agent.llm}.api.protocol must be openai`);
            }
            if (!llm.api?.baseUrl) {
                errors.push(`llms.${agent.llm}.api.baseUrl is required for API access on the codex runtime`);
            }
        }
        if (name === 'dsh' && (!llm.api || !llm.api.baseUrl)) {
            errors.push(`llms.${agent.llm}.api with protocol, baseUrl and credential reference is required for DSH`);
        }
        // mini-swe-agent resolves its model through LiteLLM from the bound LLM
        // connection; without an api block it would silently fall back to the
        // interactive global setup the headless child can never complete.
        if (name === 'miniswe' && !llm.api) {
            errors.push(`llms.${agent.llm}.api with protocol, credential reference and (for custom endpoints) baseUrl is required for mini-swe`);
        }
        const protocol = llm.api?.protocol;
        const keyEnv = llm.api ? apiCredentialEnvName(llm.api) : undefined;
        // The backend is the agents key itself (r4 schema step); a legacy
        // `backend` field is reported as unsupported above and stripped here.
        const { backend: _legacyBackend, ...settings } = agent;
        const backend = name;
        // Per-runtime model pins outrank the provider default (r4 schema step).
        const defaultModel = agent.model?.trim() || llm.defaultModel?.trim() || '';
        const resolvedEnv = resolveLlmEnvironment({
            ...llm.env,
            ...(backend === 'claude' ? agent.claude?.env : {}),
        });
        const tierEnv = backend === 'claude' ? claudeTierEnvironment(agent.claude, defaultModel) : undefined;
        // Issue #5422 (r3/r6/r7): no separate `behavesAs` or raw full-ID
        // configuration key exists — the three-tier `modelMapping`
        // declaration is the single capability-slot source and the only
        // configuration source. Config completes it into the applied mapping from
        // the same source the tier environment builds from: every tier alias key
        // maps to `modelMapping.<tier>`, an omitted tier deriving from the provider
        // `defaultModel`, so editing `modelMapping` changes the applied catalog
        // identity everywhere at once. Multi-slot gateway / full-ID scenarios are
        // expressed through these tiers or an explicit full provider model ID.
        const tierOverrides = () => {
            if (backend !== 'claude') {
                return undefined;
            }
            const overrides = Object.fromEntries(Object.keys(CLAUDE_TIER_ENV)
                .map((tier) => [
                tier,
                (typeof agent.claude?.modelMapping?.[tier] === 'string' ? agent.claude.modelMapping[tier].trim() : '') || defaultModel,
            ])
                .filter(([, model]) => model !== ''));
            return Object.keys(overrides).length ? overrides : undefined;
        };
        presets[name] = {
            ...settings,
            agentBackend: backend,
            llmVia,
            reasoningEffort: llm.reasoningEffort,
            maxConcurrentSessions: llm.maxConcurrentSessions,
            // Claude owns its model names; other runtimes never receive this metadata.
            modelMapping: tierOverrides(),
            model: defaultModel,
            apiKey: keyEnv ? (process.env[keyEnv] ?? '') : '',
            apiProtocol: protocol,
            apiBaseUrl: llm.api?.baseUrl,
            env: tierEnv ? { ...tierEnv, ...resolvedEnv } : resolvedEnv,
            missingEnvReferences: [
                ...Object.entries(llm.env ?? {}).map(([key, value]) => [`llms.${agent.llm}.env.${key}`, value]),
                ...Object.entries(backend === 'claude' ? agent.claude?.env ?? {} : {}).map(([key, value]) => [`${field}.claude.env.${key}`, value]),
            ].flatMap(([path, value]) => {
                const reference = credentialEnvName(value);
                return reference && !process.env[reference]?.trim() ? [`${path} (${reference})`] : [];
            }),
            credentialEnvKeys: [...credentialEnvKeys],
        };
    }
    // Issue #5679: a bare Claude alias resolves only inside Claude Code; every
    // other backend would put the alias string itself on the wire. A binding
    // shared across that boundary must pin the wire model and declare the
    // three tiers under claude.modelMapping for the Claude capability slots, so both
    // providers send the same model ID.
    for (const [llmName, backends] of backendsByLlm) {
        if (backends.size < 2 || !backends.has('claude')) {
            continue;
        }
        const llm = llms[llmName];
        const model = llm.defaultModel?.trim();
        if (model && BARE_CLAUDE_ALIAS.test(model)) {
            const others = [...backends].filter((backend) => backend !== 'claude').join('/');
            errors.push(`llms.${llmName}.defaultModel "${model}" is a bare Claude alias; Claude resolves it internally while ${others} send it literally. Pin the wire model in llms.${llmName}.defaultModel and declare the three tiers under agents.<name>.claude.modelMapping`);
        }
    }
    if (!errors.length) {
        // llms.defaultModel is optional and was validated above; an empty preset
        // model is its internal representation for "use the runtime's native
        // default".
        const validation = validateAgentRuntimes(presets, { allowUnconfiguredModel: true });
        if (!validation.ok) {
            errors.push(...validation.errors.map((error) => {
                for (const [name, preset] of Object.entries(presets)) {
                    if (!explicitModels.has(name)) {
                        error = error.replace(`agents.${name}.model`, `llms.${preset.llm}.defaultModel`);
                    }
                    error = error.replace(`agents.${name}.agentBackend`, `agents.${name}`);
                }
                return error;
            }));
        }
    }
    return errors.length ? { ok: false, errors } : { ok: true, presets };
}
/** Validate only the selected runtime's secrets; dormant entries need no credentials. */
export function validateResolvedAgent(preset) {
    if (typeof preset.model !== 'string') {
        return `llms.${preset.llm}.defaultModel must be a string when set`;
    }
    if (preset.missingEnvReferences?.length) {
        return `External environment references are missing or empty: ${preset.missingEnvReferences.join(', ')}`;
    }
    if (preset.agentBackend === 'agy') {
        // Antigravity owns its Google sign-in and quota (isolated HOME, `agy acp
        // --login`); no API credential from llms.*.api is used by this backend.
        return undefined;
    }
    if (preset.agentBackend === 'codex') {
        // ChatGPT access (Issue #5338): the login state lives in the Codex CLI
        // (auth.json under CODEX_HOME) and surfaces as its own explicit provider
        // errors — no API credential is involved, so none is required here.
        if (!preset.apiProtocol) {
            return undefined;
        }
        // API access on the codex runtime keeps the same explicit credential
        // error as every other runtime; it is never reported as (or silently
        // degraded to) a ChatGPT login problem.
        if (!preset.apiKey.trim()) {
            return `The credential referenced by llms.${preset.llm}.api.apiKey is missing`;
        }
        return undefined;
    }
    if (!preset.apiProtocol) {
        return `llms.${preset.llm}.api is required for this runtime`;
    }
    if (!preset.apiKey.trim()) {
        return `The credential referenced by llms.${preset.llm}.api.apiKey is missing`;
    }
    return undefined;
}
