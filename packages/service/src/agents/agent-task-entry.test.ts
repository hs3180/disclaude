import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInputContext, CwdResolution, IncomingMessage } from '@disclaude/core';
import type { BackgroundAgentTaskRequest } from './background-agent-tasks.js';
import type { AgentTaskResult } from './agent-task-runner.js';
import { AgentTaskEntry, AgentTaskEntryError, type AgentTaskEntryHandle, type AgentTaskEntryRequest } from './agent-task-entry.js';
import { bindVerifiedInputContext, getIncomingInputSource, registerFeishuInputSource } from './input-provenance.js';
import { admitVerifiedTurn, releaseVerifiedTurn, type ActiveVerifiedTurn } from './verified-turn.js';

const admitted: ActiveVerifiedTurn[] = [];
let root: string;
afterEach(() => {
  for (const turn of admitted.splice(0)) { releaseVerifiedTurn(turn); }
  if (root) { rmSync(root, { recursive: true, force: true }); }
});

function verified(chatId: string, actorId: string, threadRootId?: string): AgentInputContext {
  const message: IncomingMessage = { messageId: `${chatId}-${actorId}-om`, chatId, userId: actorId,
    content: 'run it', messageType: 'text', ...(threadRootId ? { metadata: { threadRootId } } : {}) };
  const context: AgentInputContext = { chatId, actorId, sourceMessageId: message.messageId,
    ...(threadRootId ? { threadRootId } : {}) };
  registerFeishuInputSource(message, 'om-platform-source', 'user');
  return bindVerifiedInputContext(context, getIncomingInputSource(message));
}

function gate<T>(): { promise: Promise<T>; release(value: T): void; reject(reason: unknown): void } {
  let release!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, fail) => { release = resolve; reject = fail; });
  return { promise, release, reject };
}

type OwnedTask = { id: string; request: BackgroundAgentTaskRequest; stop: ReturnType<typeof vi.fn>; settle(result: AgentTaskResult): void; reject(error: Error): void };

/** Stands in for BackgroundAgentTasks: records the trusted request it was given and
 * lets each test settle the native promise by hand. */
function fakeOwner() {
  const tasks = new Map<string, OwnedTask>();
  let sequence = 0;
  const start = vi.fn((operationId: string, request: BackgroundAgentTaskRequest): Promise<AgentTaskEntryHandle> => {
    const id = `task-${++sequence}-${operationId}`;
    const native = gate<AgentTaskResult>();
    const stop = vi.fn();
    tasks.set(id, { id, request: Object.freeze({ ...request }), stop, settle: native.release, reject: native.reject });
    return Promise.resolve({ id, native: native.promise, stop });
  });
  return { owner: { start }, start, tasks };
}

const request = (overrides: Record<string, unknown> = {}): AgentTaskEntryRequest =>
  ({ chatId: 'oc-a', task: 'summarize the logs', workingDirectory: 'sub', operationId: 'op-1', ...overrides } as AgentTaskEntryRequest);

async function refusal(promise: Promise<unknown>): Promise<AgentTaskEntryError> {
  try { await promise; } catch (error) { expect(error).toBeInstanceOf(AgentTaskEntryError); return error as AgentTaskEntryError; }
  throw new Error('expected the entry to refuse the task');
}

let project: string, workspace: string, outside: string;
let resolution: CwdResolution;
const projectManager = { resolveCwd: vi.fn(() => resolution), getWorkspaceDir: vi.fn(() => workspace) };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'disclaude-task-entry-')));
  project = join(root, 'project'); workspace = join(root, 'workspace'); outside = join(root, 'outside');
  for (const directory of [join(project, 'sub'), join(project, 'deeper'), workspace, outside]) { mkdirSync(directory, { recursive: true }); }
  writeFileSync(join(project, 'notes.txt'), 'not a directory');
  symlinkSync(outside, join(project, 'escape'));
  resolution = { effectiveCwd: project, boundWorkingDir: project, reason: 'bound' };
  projectManager.resolveCwd.mockReset();
  projectManager.resolveCwd.mockImplementation(() => resolution);
});

describe('agent task entry (Issue #5549 authenticated subtask entry)', () => {
  it('starts a task under the service-recorded identity of the chat\'s verified turn', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice', 'om-topic'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });

    expect(await entry.start(request())).toEqual({ id: 'task-1-op-1', state: 'running' });
    expect(owner.start).toHaveBeenCalledTimes(1);
    expect(owner.start).toHaveBeenCalledWith('op-1', {
      task: 'summarize the logs', workingDirectory: join(project, 'sub'), projectRoot: project,
      chatId: 'oc-a', senderOpenId: 'ou-alice', sourceMessageId: 'om-platform-source', threadRootId: 'om-topic',
    });
    expect(await entry.result('task-1-op-1', 'oc-a')).toEqual({ id: 'task-1-op-1', state: 'running' });
  });

  it('refuses every identity field a caller could supply', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });

    for (const forged of [{ senderOpenId: 'ou-forged' }, { sourceMessageId: 'om-forged' }, { actorId: 'ou-forged' },
      { projectRoot: '/etc' }, { threadRootId: 'om-forged-topic' }, { chatType: 'p2p' }]) {
      expect((await refusal(entry.start(request(forged)))).code).toBe('invalid-request');
    }
    expect((await refusal(entry.start({ ...request(), chatId: '' }))).code).toBe('invalid-request');
    expect((await refusal(entry.start({ ...request(), task: '   ' }))).code).toBe('invalid-request');
    expect((await refusal(entry.start({ ...request(), operationId: '../x' }))).code).toBe('invalid-request');
    expect((await refusal(entry.start([request()]))).code).toBe('invalid-request');
    expect(owner.start).not.toHaveBeenCalled();
  });

  it('refuses a chat that is not serving a verified human turn', async () => {
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });

    expect((await refusal(entry.start(request()))).code).toBe('no-verified-turn');
    admitted.push(admitVerifiedTurn(verified('oc-b', 'ou-bob'))!);
    expect((await refusal(entry.start(request()))).code).toBe('no-verified-turn');
    expect(owner.start).not.toHaveBeenCalled();
  });

  it('resolves the directory against the chat Project and refuses every escape', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });

    expect((await refusal(entry.start(request({ workingDirectory: outside })))).code).toBe('invalid-request');
    expect((await refusal(entry.start(request({ workingDirectory: 'missing' })))).code).toBe('directory-unavailable');
    expect((await refusal(entry.start(request({ workingDirectory: 'notes.txt' })))).code).toBe('directory-unavailable');
    expect((await refusal(entry.start(request({ workingDirectory: 'escape' })))).code).toBe('directory-outside-project');
    expect((await refusal(entry.start(request({ workingDirectory: '../outside' })))).code).toBe('directory-outside-project');
    expect(owner.start).not.toHaveBeenCalled();

    resolution = { effectiveCwd: undefined, boundWorkingDir: project, reason: 'bound-missing' };
    expect((await refusal(entry.start(request()))).code).toBe('project-unavailable');
    expect(projectManager.getWorkspaceDir).not.toHaveBeenCalled();
    expect(owner.start).not.toHaveBeenCalled();

    // An unbound chat runs in its workspace, as its main agent does; the request still resolves inside it.
    resolution = { effectiveCwd: undefined, boundWorkingDir: undefined, reason: 'unbound' };
    await entry.start(request({ workingDirectory: '.' }));
    expect(owner.start).toHaveBeenLastCalledWith('op-1', expect.objectContaining({ projectRoot: workspace, workingDirectory: workspace }));
    expect((await refusal(entry.start(request({ workingDirectory: '../outside', operationId: 'op-2' })))).code).toBe('directory-outside-project');
    expect(owner.start).toHaveBeenCalledTimes(1);
  });

  it('keeps a task running until its native work settles, then reports the native outcome', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });
    const { id } = await entry.start(request());
    const owned = owner.tasks.get(id)!;

    expect(await entry.result(id, 'oc-a')).toEqual({ id, state: 'running' });
    expect(await entry.result(id, 'oc-a', { wait: 0.02 })).toEqual({ id, state: 'running' });

    owned.settle({ id, outcome: 'succeeded', text: 'done', truncated: true });
    expect(await entry.result(id, 'oc-a', { wait: 5 })).toEqual({ id, state: 'settled', outcome: 'succeeded', text: 'done', truncated: true });

    const failed = await entry.start(request({ operationId: 'op-2' }));
    owner.tasks.get(failed.id)!.settle({ id: failed.id, outcome: 'failed', text: '', truncated: false, error: 'boom' });
    expect(await entry.result(failed.id, 'oc-a')).toEqual({ id: failed.id, state: 'settled', outcome: 'failed', text: '', truncated: false, error: 'boom' });

    const crashed = await entry.start(request({ operationId: 'op-3' }));
    owner.tasks.get(crashed.id)!.reject(new Error('iterator exited'));
    await vi.waitFor(() => expect(entry.result(crashed.id, 'oc-a')).resolves.toMatchObject({ state: 'settled', outcome: 'failed', error: 'iterator exited' }));
  });

  it('scopes results and stop to the owning chat and stops only the named task', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    admitted.push(admitVerifiedTurn(verified('oc-b', 'ou-bob'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });
    const a1 = await entry.start(request());
    const a2 = await entry.start(request({ operationId: 'op-2' }));
    const b1 = await entry.start(request({ chatId: 'oc-b', operationId: 'op-3' }));
    expect(owner.tasks.get(b1.id)!.request.senderOpenId).toBe('ou-bob');

    expect((await refusal(entry.result(b1.id, 'oc-a'))).code).toBe('not-found');
    expect(() => entry.stop(b1.id, 'oc-a')).toThrow(AgentTaskEntryError);
    expect((await refusal(entry.result('task-none', 'oc-a'))).code).toBe('not-found');

    expect(entry.stop(a1.id, 'oc-a')).toEqual({ id: a1.id, stopped: true });
    expect(entry.stop(a1.id, 'oc-a')).toEqual({ id: a1.id, stopped: true });
    expect(owner.tasks.get(a1.id)!.stop).toHaveBeenCalledTimes(2);
    expect(owner.tasks.get(a2.id)!.stop).not.toHaveBeenCalled();
    expect(owner.tasks.get(b1.id)!.stop).not.toHaveBeenCalled();
    expect(await entry.result(a2.id, 'oc-a')).toEqual({ id: a2.id, state: 'running' });

    owner.tasks.get(a1.id)!.settle({ id: a1.id, outcome: 'stopped', text: '', truncated: false });
    expect(await entry.result(a1.id, 'oc-a')).toEqual({ id: a1.id, state: 'settled', outcome: 'stopped', text: '', truncated: false });
    expect(entry.stop(a1.id, 'oc-a')).toEqual({ id: a1.id, stopped: false });
  });

  it('close refuses new tasks and settles the handles it owns', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    const owner = fakeOwner();
    const entry = new AgentTaskEntry({ owner: owner.owner, projectManager });
    const { id } = await entry.start(request());

    let closed = false;
    const closing = entry.close(); void closing.then(() => { closed = true; });
    for (let i = 0; i < 3; i++) { await new Promise(resolve => setImmediate(resolve)); }
    expect(owner.tasks.get(id)!.stop).toHaveBeenCalledTimes(1);
    expect(closed).toBe(false);
    expect((await refusal(entry.start(request({ operationId: 'op-2' })))).code).toBe('closing');
    expect(owner.start).toHaveBeenCalledTimes(1);

    owner.tasks.get(id)!.settle({ id, outcome: 'stopped', text: '', truncated: false });
    await closing;
    expect(await entry.result(id, 'oc-a')).toMatchObject({ state: 'settled', outcome: 'stopped' });
  });

  it('surfaces an owner refusal and never tracks a task the owner did not start', async () => {
    admitted.push(admitVerifiedTurn(verified('oc-a', 'ou-alice'))!);
    const start = vi.fn(() => Promise.reject(new Error('Background operation already belongs to different work')));
    const entry = new AgentTaskEntry({ owner: { start }, projectManager });

    const error = await refusal(entry.start(request()));
    expect(error.code).toBe('rejected');
    expect(error.message).toBe('Background operation already belongs to different work');
    expect((await refusal(entry.result('any', 'oc-a'))).code).toBe('not-found');
  });
});
