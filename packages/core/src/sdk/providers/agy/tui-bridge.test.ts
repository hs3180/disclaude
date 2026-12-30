/**
 * End-to-end TUI card bridge tests (Issue #5807, stage 3, policy a).
 *
 * A fake `agy` TUI runs over the real python3 pty helper and draws the same
 * approval / ask_question screens the real TUI uses. Answers arrive through
 * the host card seam (`onUserInput`): allow, deny, question option and
 * timeout all have to reach the terminal as keystrokes and land in the final
 * reply (or turn failure) deterministically.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInputContext, AgentInputRequest } from '../../user-input.js';
import { ptyAvailable } from './pty.js';
import {
  AgyTuiSparePool,
  prewarmAgySpares,
  runAgyTuiTurn,
  type AgyTuiTurnOptions,
} from './transport-tui.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disclaude-agy-tui-'));
  dirs.push(dir);
  return dir;
}

const hasPty =
  ptyAvailable() && spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0;

const FAKE_TUI = String.raw`#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const home = process.env.HOME;
const base = path.join(home, '.gemini', 'antigravity-cli');
const args = process.argv.slice(2);
const convAt = args.indexOf('--conversation');
let activeId = convAt >= 0 ? args[convAt + 1] : '';
let state = 'ready';
let promptKind = '';
let picked = 1;
let subject = '';
let transcriptFile = '';
let input = '';
const reset = () => process.stdout.write('\x1bc');
const drawReady = () => {
  reset();
  process.stdout.write('Antigravity TUI\n\n? for shortcuts\n');
};
const drawDialog = () => {
  reset();
  if (promptKind === 'approval') {
    process.stdout.write(
      subject + '\n\n' +
      (picked === 1 ? '> ' : '  ') + '1. Yes, allow once\n' +
      (picked === 2 ? '> ' : '  ') + '2. No, deny\n\n' +
      '↑/↓ Navigate · enter Submit\n'
    );
  } else {
    process.stdout.write(
      'Question 1/1: Which color?\n\n' +
      (picked === 1 ? '> ' : '  ') + '1. Red\n' +
      (picked === 2 ? '> ' : '  ') + '2. Blue\n\n' +
      'esc Skip\n'
    );
  }
};
const openConversation = (prefix) => {
  if (!activeId) {
    activeId = prefix + '-' + process.pid + '-' + Date.now();
  }
  fs.mkdirSync(path.join(base, 'conversations'), { recursive: true });
  const db = path.join(base, 'conversations', activeId + '.db');
  if (!fs.existsSync(db)) fs.writeFileSync(db, '');
  transcriptFile = path.join(base, 'brain', activeId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  if (!fs.existsSync(transcriptFile)) fs.writeFileSync(transcriptFile, '');
};
const appendDone = (content) => {
  fs.appendFileSync(
    transcriptFile,
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content,
      tool_calls: [],
    }) + '\n'
  );
};
const startDialog = (kind, why) => {
  state = 'dialog';
  promptKind = kind;
  subject = why;
  picked = 1;
  input = '';
  openConversation(kind);
  drawDialog();
};
const finish = (answer) => {
  appendDone(promptKind + ' answered: ' + answer);
  state = 'ready';
  promptKind = '';
  input = '';
  drawReady();
};
process.stdin.setEncoding('utf8');
try { process.stdin.setRawMode(true); } catch {}
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  if (state === 'ready') {
    input += chunk.replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, '');
    const submit = input.indexOf('\r');
    if (submit < 0) return;
    const text = input.slice(0, submit);
    input = input.slice(submit + 1);
    if (!text.trim()) return;
    if (text.includes('APPROVE')) startDialog('approval', 'Run dangerous tool');
    else if (text.includes('QUESTION')) startDialog('question', '');
    else {
      openConversation('conv');
      appendDone('normal reply');
      drawReady();
    }
    return;
  }
  if (chunk.includes('\x1b[B')) {
    picked = picked === 1 ? 2 : 1;
    drawDialog();
  } else if (chunk.includes('\r')) {
    const answer =
      promptKind === 'approval'
        ? picked === 1 ? 'Yes' : 'No'
        : picked === 1 ? 'Red' : 'Blue';
    finish(answer);
  }
});
drawReady();
`;

function fixture(): { home: string; cwd: string; binary: string } {
  const root = tempDir();
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const binary = join(root, 'agy-fake');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(binary, FAKE_TUI);
  chmodSync(binary, 0o755);
  return { home, cwd, binary };
}

const inputContext = {
  chatId: 'oc_agy_bridge',
  actorId: 'ou_agy_bridge',
  sourceMessageId: 'om_agy_bridge',
} as AgentInputContext;

function options(
  fx: { home: string; cwd: string; binary: string },
  prompt: string,
  onUserInput?: AgyTuiTurnOptions['onUserInput'],
  extra: Partial<AgyTuiTurnOptions> = {}
): AgyTuiTurnOptions {
  return {
    binary: fx.binary,
    accountHome: fx.home,
    cwd: fx.cwd,
    prompt,
    env: { PATH: process.env.PATH },
    helpText: '',
    mode: 'auto',
    approvalPolicy: 'ask',
    inputContext,
    onUserInput,
    sessionKey: 'sess-bridge',
    turnId: 'turn-bridge',
    startTimeoutMs: 8_000,
    submitTimeoutMs: 8_000,
    timeoutMs: 10_000,
    idleTimeoutMs: 4_000,
    idleMs: 150,
    pollMs: 20,
    cardTimeoutMs: 2_000,
    ...extra,
  };
}

describe('agy TUI approval and ask_question card bridge', () => {
  it.skipIf(!hasPty)('sends an approval card and allows agy when 允许 is picked', async () => {
    const fx = fixture();
    const seen: Array<{ request: AgentInputRequest; context?: AgentInputContext }> = [];
    const result = await runAgyTuiTurn(
      options(fx, 'APPROVE this tool', async (request, context) => {
        seen.push({ request, context });
        await request.respond({ approval: { answers: ['允许'] } });
      })
    );
    expect(result.outcome).toBe('success');
    expect(result.failure).toBeUndefined();
    expect(result.text).toBe('approval answered: Yes');
    expect(result.declined).toBeUndefined();
    expect(result.conversationId).toMatch(/^approval-/);
    expect(seen).toHaveLength(1);
    expect(seen[0].context).toEqual(inputContext);
    expect(seen[0].request).toMatchObject({
      kind: 'rpc',
      threadId: 'agy:sess-bridge',
      turnId: 'turn-bridge',
      isBlocking: true,
    });
    expect(seen[0].request.itemId).toMatch(/^approval:/);
    expect(seen[0].request.questions).toEqual([
      {
        id: 'approval',
        header: 'agy 工具审批',
        question: 'agy 请求执行工具/操作：\nRun dangerous tool\n\n是否允许？',
        isOther: false,
        isSecret: false,
        options: [
          { label: '允许', description: '允许 agy 执行该操作' },
          { label: '拒绝', description: '拒绝，让 agy 继续运行并记录拒绝' },
        ],
      },
    ]);
  });

  it.skipIf(!hasPty)(
    'navigates to No when the card answer is 拒绝 and records the decline',
    async () => {
      const fx = fixture();
      const result = await runAgyTuiTurn(
        options(fx, 'APPROVE this tool', async (request) => {
          await request.respond({ approval: { answers: ['拒绝'] } });
        })
      );
      expect(result.outcome).toBe('success');
      expect(result.text).toContain('approval answered: No');
      expect(result.text).toContain(
        'agy asked for approval to run one of its own tools, and it was declined:'
      );
      expect(result.text).toContain('Run dangerous tool');
      expect(result.declined).toEqual(['Run dangerous tool']);
    }
  );

  it.skipIf(!hasPty)(
    'fails closed with an explicit timeout note when nobody answers the card',
    async () => {
      const fx = fixture();
      const result = await runAgyTuiTurn(
        options(fx, 'APPROVE this tool', () => Promise.resolve(), { cardTimeoutMs: 150 })
      );
      expect(result.outcome).toBe('success');
      expect(result.text).toContain('approval answered: No');
      expect(result.text).toContain('审批超时，已按拒绝处理');
      expect(result.declined?.[0]).toContain('Run dangerous tool');
    }
  );

  it.skipIf(!hasPty)('bridges ask_question to one card and picks the selected option', async () => {
    const fx = fixture();
    const seen: AgentInputRequest[] = [];
    const result = await runAgyTuiTurn(
      options(fx, 'QUESTION me', async (request) => {
        seen.push(request);
        await request.respond({ q1: { answers: ['Blue'] } });
      })
    );
    expect(result.outcome).toBe('success');
    expect(result.failure).toBeUndefined();
    expect(result.text).toBe('question answered: Blue');
    expect(seen).toHaveLength(1);
    expect(seen[0].itemId).toMatch(/^question:/);
    expect(seen[0].questions).toEqual([
      {
        id: 'q1',
        header: 'Question 1',
        question: 'Which color?',
        isOther: true,
        isSecret: false,
        options: [
          { label: 'Red', description: '' },
          { label: 'Blue', description: '' },
        ],
      },
    ]);
  });

  it.skipIf(!hasPty)('fails the turn when ask_question has no input card surface', async () => {
    const fx = fixture();
    const result = await runAgyTuiTurn(options(fx, 'QUESTION me'));
    expect(result.outcome).toBe('failed');
    expect(result.failure?.status).toBe(502);
    expect(result.failure?.kind).toBe('api_error');
    expect(result.failure?.message).toContain('ask_question needs an interactive input card');
  });

  it.skipIf(!hasPty)(
    'prewarms at most three spares and reuses the process across turns',
    async () => {
      const fx = fixture();
      const pool = new AgyTuiSparePool();
      try {
        expect(pool.max).toBe(3);
        expect(pool.ttlMs).toBe(10 * 60_000);
        await prewarmAgySpares(pool, 5, {
          binary: fx.binary,
          accountHome: fx.home,
          cwd: fx.cwd,
          env: { PATH: process.env.PATH },
          helpText: '',
        });
        expect(pool.size).toBe(3);
        const first = await runAgyTuiTurn(
          options(fx, 'hello there', undefined, { sparePool: pool })
        );
        expect(first.outcome).toBe('success');
        expect(first.text).toBe('normal reply');
        expect(first.conversationId).toBeTruthy();
        expect(pool.size).toBe(3);
        const second = await runAgyTuiTurn(
          options(fx, 'follow up', undefined, {
            sparePool: pool,
            conversationId: first.conversationId,
          })
        );
        expect(second.outcome).toBe('success');
        expect(second.text).toBe('normal reply');
        expect(second.conversationId).toBe(first.conversationId);
        expect(pool.size).toBe(3);
      } finally {
        await pool.closeAll();
      }
    }
  );
});
