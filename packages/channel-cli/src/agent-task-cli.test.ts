import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const chatId = 'oc_0123456789012345678901234567890123';
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {await new Promise<void>(done => server.close(() => done()));}
  for (const dir of dirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

/** Fake service: records every POST and answers per path with the entry's success shapes. */
async function fixture() {
  const requests: Array<{ path?: string; token?: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {res.end(JSON.stringify({ pong: true })); return;}
    let body = '';
    for await (const chunk of req) {body += chunk;}
    const parsed = JSON.parse(body) as Record<string, unknown>;
    requests.push({ path: req.url, token: req.headers.authorization, body: parsed });
    const replies: Record<string, unknown> = {
      '/api/agent-tasks': { ok: true, id: 'task-1', state: 'running' },
      '/api/agent-tasks/result': { ok: true, id: 'task-1', state: 'settled', outcome: 'succeeded', truncated: true, text: 'done' },
      '/api/agent-tasks/stop': { ok: true, id: 'task-1', stopped: true },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(replies[req.url ?? ''] ?? { ok: false, message: 'unexpected path' }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); servers.push(server);
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

async function cli(command: string, args: string[], url: string, stdin = '') {
  const child = spawn(process.execPath, [resolve('bin/disclaude.js'), 'channel', command, '--chat', chatId, ...args], {
    env: { ...process.env, DISCLAUDE_API_BASE_URL: url, DISCLAUDE_API_TOKEN: 'test-api-token' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => {stdout += chunk;}); child.stderr.on('data', chunk => {stderr += chunk;});
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((done, reject) => {child.once('error', reject); child.once('close', done);});
  const lines = stdout.trim().split('\n');
  expect(lines, stderr).toHaveLength(1);
  return { code, stdout, result: JSON.parse(lines[0]) as Record<string, unknown>, stderr };
}

describe('disclaude channel agent_task_* (Issue #5549)', () => {
  it.each(['flag', 'file', 'stdin'])('starts a task from %s with only the chat selector and the task itself', async input => {
    const f = await fixture();
    const args = ['--dir', 'packages/service', '--operation-id', 'subtask:om_origin'];
    let stdin = '';
    if (input === 'flag') {args.push('--task', 'Summarize failing tests');}
    if (input === 'file') {
      const dir = mkdtempSync(join(tmpdir(), 'agent-task-cli-')); dirs.push(dir);
      const file = join(dir, 'task with spaces.md'); writeFileSync(file, 'Summarize failing tests');
      args.push('--task-file', file);
    }
    if (input === 'stdin') {stdin = 'Summarize failing tests';}
    const { code, result, stderr } = await cli('agent_task_start', args, f.url, stdin);
    expect(code).toBe(0);
    expect(result).toMatchObject({ ok: true, command: 'agent_task_start', chatId, task: { id: 'task-1', state: 'running' } });
    // The body is exactly the entry's request shape: no identity field is added by the CLI.
    expect(f.requests).toEqual([{ path: '/api/agent-tasks', token: 'Bearer test-api-token', body: {
      chatId, task: 'Summarize failing tests', workingDirectory: 'packages/service', operationId: 'subtask:om_origin',
    } }]);
    expect(stderr).not.toContain('test-api-token');
  });

  it('rejects identity flags and forwards nothing when the task, directory or operation key is missing', async () => {
    const f = await fixture();
    const forged = await cli('agent_task_start', ['--task', 'x', '--dir', 'a', '--operation-id', 'k', '--actor', 'ou_someone'], f.url);
    expect(forged.code).toBe(1);
    expect(forged.result).toMatchObject({ ok: false, command: 'agent_task_start' });
    expect(String(forged.result.error)).toContain('Unknown option: --actor');
    for (const args of [
      ['--dir', 'packages/service', '--operation-id', 'k'],
      ['--task', 'x', '--operation-id', 'k'],
      ['--task', 'x', '--dir', 'packages/service'],
    ]) {
      const missing = await cli('agent_task_start', args, f.url);
      expect(missing.code).toBe(1);
      expect(missing.result.ok).toBe(false);
    }
    expect(f.requests).toEqual([]);
  });

  it('reads a result with or without --wait and surfaces the settled shape instead of treating the call as completion', async () => {
    const f = await fixture();
    const waited = await cli('agent_task_result', ['--id', 'task-1', '--wait', '2.5'], f.url);
    expect(waited.code).toBe(0);
    expect(waited.result).toMatchObject({ ok: true, command: 'agent_task_result', task: { id: 'task-1', state: 'settled', outcome: 'succeeded', truncated: true, text: 'done' } });
    expect(f.requests[0]?.body).toEqual({ chatId, id: 'task-1', wait: 2.5 });
    const immediate = await cli('agent_task_result', ['--id', 'task-1'], f.url);
    expect(immediate.code).toBe(0);
    expect(f.requests[1]?.body).toEqual({ chatId, id: 'task-1' });
    for (const bad of ['-1', 'abc', '']) {
      const invalid = await cli('agent_task_result', ['--id', 'task-1', '--wait', bad], f.url);
      expect(invalid.code, `--wait ${JSON.stringify(bad)}`).toBe(1);
    }
    expect(f.requests).toHaveLength(2);
  });

  it('stops only the named task and echoes the service verdict', async () => {
    const f = await fixture();
    const { code, result } = await cli('agent_task_stop', ['--id', 'task-1'], f.url);
    expect(code).toBe(0);
    expect(result).toMatchObject({ ok: true, command: 'agent_task_stop', task: { id: 'task-1', stopped: true } });
    expect(f.requests).toEqual([{ path: '/api/agent-tasks/stop', token: 'Bearer test-api-token', body: { chatId, id: 'task-1' } }]);
    const missing = await cli('agent_task_stop', [], f.url);
    expect(missing.code).toBe(1);
  });

  it('dry-run validates locally and prints the payload without any network call', async () => {
    const f = await fixture();
    const { code, result } = await cli('agent_task_start', ['--dry-run', '--task', 'x', '--dir', 'packages/service', '--operation-id', 'k'], f.url);
    expect(code).toBe(0);
    expect(result).toMatchObject({ ok: true, dryRun: true, validation: 'local-input', payload: { chatId, task: 'x', workingDirectory: 'packages/service', operationId: 'k' } });
    expect(f.requests).toEqual([]);
  });

  it('advertises the three commands in help with no identity flag', async () => {
    const f = await fixture();
    const child = spawn(process.execPath, [resolve('bin/disclaude.js'), 'channel', 'agent_task_start', '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = ''; child.stdout.on('data', chunk => {text += chunk;}); child.stderr.on('data', chunk => {text += chunk;});
    const code = await new Promise<number | null>((done, reject) => {child.once('error', reject); child.once('close', done);});
    expect(code).toBe(0);
    expect(text).toContain('Usage: disclaude channel agent_task_start');
    expect(text).toContain('--operation-id');
    expect(text).not.toContain('--actor');
    expect(f.requests).toEqual([]);
  });
});
