/**
 * Unit tests for the agy provider's pure/portable helpers (Issue #5807):
 * screen state machine, transcript reader, continuation/replay decision,
 * cloak/U+2060 rewriting, cumulative usage diff, prompt chunking/attachments
 * and failure/notice classification (including the screen-untrusted log
 * fallback path).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnsiScreen,
  AGY_BUSY,
  AGY_READY,
  AGY_SENDING,
  analyzeScreen,
  approvalKey,
  approvalPromptOf,
  askingApproval,
  choicesOf,
  isScreenAtRest,
  promptKind,
  questionsFromScreen,
  startupNotice,
} from './screen.js';
import {
  TranscriptTail,
  askQuestionsOfTranscript,
  finalOf,
  parseTranscriptRow,
  readTranscriptLines,
  toolBatchOf,
  toolCallsInRows,
  toolIdentity,
  transcriptLineCount,
  transcriptPath,
  transcriptRows,
  turnMarkedDone,
} from './transcript.js';
import {
  DEFAULT_KEEP_CONVERSATION_MS,
  branchConversation,
  clearSessionState,
  decideContinuation,
  emptySessionState,
  forgetSessionRecord,
  forkConversation,
  loadSessionState,
  pruneSessions,
  recordSessionTurn,
  rememberedConversationIds,
  replyHash,
  saveSessionState,
  snapshotConversation,
} from './session-store.js';
import {
  cloak,
  cloakUser,
  defuseSlashCommands,
  outgoing,
  restoreSlashCommands,
  reword,
  turnsAway,
  hint,
} from './cloak.js';
import {
  CumulativeUsageTracker,
  ZERO_TOTALS,
  diffUsage,
  totalsFromCounts,
  totalsOf,
  usageMetadata,
  type UsageTotals,
} from './usage.js';
import {
  AGY_INPUT_BUDGET_BYTES,
  AGY_MAX_MESSAGE_BYTES,
  PromptTooLargeError,
  buildReplayHistory,
  cleanupAttachments,
  prepareAgyPrompt,
  preparePromptText,
  splitByBytes,
} from './prompt.js';
import {
  AGY_JOINER,
  agyTuiEnv,
  attachmentPastes,
  keyless,
  pastedPaths,
  promptHasInput,
  queuedCount,
  textPastes,
  typable,
} from './tui-input.js';
import {
  hasQuotaSignal,
  logQuotaFailure,
  noticeFailure,
  retryAbortFailure,
  retryQuotaFailure,
  screenTail,
  withRecovery,
} from './notices.js';
import { writeConversation } from './seed.js';

const dirs: string[] = [];
const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'disclaude-agy-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeTranscriptRow(home: string, id: string, rows: unknown[]): void {
  const file = transcriptPath(home, id);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

function appendTranscriptRow(home: string, id: string, row: unknown): void {
  const file = transcriptPath(home, id);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(row)}\n`, { flag: 'a', encoding: 'utf8' });
}

function touchStore(home: string, id: string): void {
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.db`), 'fake-store');
}

describe('screen state machine', () => {
  it('folds ANSI cursor writes, clears and scrollback into a text grid', () => {
    const screen = new AnsiScreen(5, 20);
    screen.feed('hello\r\nworld');
    expect(screen.snapshot()).toBe('hello\nworld');
    screen.feed('\x1b[1;1H\x1b[2Kreplaced');
    expect(screen.snapshot()).toBe('replaced\nworld');
    screen.feed('\n\n\n\n\n\noverflow');
    expect(screen.snapshot()).toContain('overflow');
    const partial = new AnsiScreen(5, 20);
    partial.feed('abc\x1b[');
    partial.feed('2Dxy');
    expect(partial.snapshot()).toBe('axy');
  });

  it('recognizes ready, busy and sending markers', () => {
    expect(analyzeScreen(`> \n${AGY_READY}`)).toMatchObject({
      ready: true,
      busy: false,
      sending: false,
      promptKind: '',
    });
    expect(isScreenAtRest(analyzeScreen('? for shortcuts'))).toBe(true);
    const busy = analyzeScreen(`${AGY_BUSY}\nWorking...`);
    expect(busy.busy).toBe(true);
    expect(isScreenAtRest(busy)).toBe(false);
    const sending = analyzeScreen(`${AGY_BUSY}\n⎿ ${AGY_SENDING}`);
    expect(sending.sending).toBe(true);
  });

  it('parses an approval prompt and picks allow/deny keys', () => {
    const screen = [
      'Bash(rm -rf build)',
      '? Allow running this tool?',
      '1. Yes, run once',
      '2. Yes, always allow',
      '3. No, deny',
      '↑/↓ Navigate · enter Confirm',
    ].join('\n');
    expect(askingApproval(screen)).toBe(true);
    expect(promptKind(screen)).toBe('approval');
    const prompt = approvalPromptOf(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.choices.map((c) => c.text)).toEqual([
      'Yes, run once',
      'Yes, always allow',
      'No, deny',
    ]);
    expect(prompt?.subject).toBe('Bash(rm -rf build)');
    expect(approvalKey(prompt!, true)).toBe('1');
    expect(approvalKey(prompt!, false)).toBe('3');
  });

  it('parses ask_question screens', () => {
    const screen = [
      'Question 1/2: Which environment?',
      ' 1. Production',
      ' 2. Staging',
      ' 3. Write-in',
      '? Which environment?',
      'esc Back',
    ].join('\n');
    expect(promptKind(screen)).toBe('question');
    const questions = questionsFromScreen(screen);
    expect(questions).toEqual([
      { question: 'Which environment?', options: ['Production', 'Staging'] },
    ]);
    expect(choicesOf(screen, /Question \d+\/\d+:/).length).toBeGreaterThan(0);
  });

  it('recognizes the folder trust dialog and choice menus', () => {
    const trust = [
      'Do you trust the contents of this project?',
      'Yes, I trust this folder',
      'No, exit',
    ].join('\n');
    expect(promptKind(trust)).toBe('trust');
    expect(analyzeScreen(trust).trustDialog).toBe(true);

    const choice = ['Select a model', '↑/↓ Navigate · enter Confirm', AGY_BUSY].join('\n');
    expect(promptKind(choice)).toBe('choice');
  });

  it('flags the startup announcement overlay', () => {
    expect(startupNotice('Auto is now the default agent mode. Press Esc.')).toBe(true);
    expect(startupNotice(`Auto is now the default agent mode\n${AGY_READY}`)).toBe(false);
  });

  it('detects prompt input, attachments and queued messages', () => {
    const typed = ['────', '> hello', '────', '? for shortcuts'].join('\n');
    expect(promptHasInput(typed)).toBe(true);
    expect(promptHasInput(['────', '────', AGY_READY].join('\n'))).toBe(false);
    const queued = [
      '● working',
      '  ▸ queued one',
      '  ▸ queued two',
      '⎿ Sending to agent...',
      '────',
      '────',
    ].join('\n');
    expect(queuedCount(queued)).toBe(2);
  });
});

describe('transcript reader', () => {
  it('parses camelCase and PascalCase rows and reads incrementally', () => {
    const home = tempHome();
    const id = 'conv-1';
    writeTranscriptRow(home, id, [
      { Type: 'USER_INPUT', Content: 'hi' },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '',
        tool_calls: [{ name: 'read_file', args: { path: 'a' } }],
        step_index: 0,
      },
    ]);
    expect(parseTranscriptRow(JSON.stringify({ Type: 'X', Status: 'DONE' }))).toMatchObject({
      type: 'X',
      status: 'DONE',
      content: undefined,
    });
    expect(transcriptLineCount(home, id)).toBe(2);
    expect(turnMarkedDone(home, id)).toBe(true);
    expect(finalOf(home, id)).toBe('');

    const tail = new TranscriptTail(home, id);
    expect(tail.poll().length).toBe(2);
    expect(tail.poll()).toEqual([]);

    appendTranscriptRow(home, id, {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'all done',
      tool_calls: [],
      step_index: 1,
    });
    const rows = tail.poll();
    expect(rows).toHaveLength(1);
    expect(finalOf(home, id)).toBe('all done');
    expect(finalOf(home, id, 2)).toBe('all done');
    expect(finalOf(home, id, 3)).toBe('');

    // Rewritten (shorter) transcript resets the tail.
    writeTranscriptRow(home, id, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'replaced' },
    ]);
    expect(tail.poll().map((row) => row.content)).toEqual(['replaced']);
  });

  it('holds partial lines until newline and extracts tool batches with raw args', () => {
    const home = tempHome();
    const id = 'conv-2';
    writeTranscriptRow(home, id, [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 0,
        tool_calls: [{ name: 'read_file', args: {} }],
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        tool_calls: [
          {
            name: 'mcp_tools_send_card',
            args: { toolSummary: 'send', title: 'Hi', waitForPreviousTools: true },
          },
          {
            name: 'ask_question',
            args: { questions: [{ question: 'Which?', options: ['A', 'B'] }] },
          },
        ],
      },
    ]);
    const batch = toolBatchOf(home, id, 0);
    expect(batch).not.toBeNull();
    expect(batch!.step).toBe(1);
    expect(batch!.calls.map((call) => call.name)).toEqual(['mcp_tools_send_card', 'ask_question']);
    expect(batch!.calls[0].args).toMatchObject({ toolSummary: 'send', title: 'Hi' });
    expect(toolIdentity('mcp_tools_send_card', { title: 'Hi', toolSummary: 'send' })).toBe(
      toolIdentity('send_card', { title: 'Hi' })
    );
    expect(toolCallsInRows(transcriptRows(home, id))).toHaveLength(3);
    expect(askQuestionsOfTranscript(home, id)).toEqual([
      { question: 'Which?', options: ['A', 'B'] },
    ]);

    const fresh = new TranscriptTail(home, id);
    const file = transcriptPath(home, id);
    const before = readTranscriptLines(home, id).length;
    writeFileSync(file, '{"type":"PLANNER_RESPONSE"', { flag: 'a' });
    expect(fresh.poll()).toHaveLength(before);
    writeFileSync(file, ',"status":"DONE","content":"x"}\n', { flag: 'a' });
    expect(fresh.poll()).toHaveLength(1);
    expect(fresh.poll()).toEqual([]);
  });
});

describe('continuation vs replay decision', () => {
  function setup(now = 1_000_000) {
    const home = tempHome();
    const id = 'conv-a';
    touchStore(home, id);
    writeTranscriptRow(home, id, [
      { type: 'USER_INPUT', content: 'q' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'answer' },
    ]);
    const state = emptySessionState();
    recordSessionTurn(state, 'chat-1', {
      conversationId: id,
      workspace: '/ws',
      lastStep: 1,
      transcriptLines: 2,
      lastReply: 'answer',
      now,
    });
    return { home, id, state, now };
  }

  it('continues a fresh matching record', () => {
    const { home, id, state, now } = setup();
    const decision = decideContinuation({
      state,
      sessionKey: 'chat-1',
      workspace: '/ws',
      home,
      now: now + 1000,
      expectedReplyHash: replyHash('answer'),
    });
    expect(decision).toMatchObject({ mode: 'continue', conversationId: id });
    const saved = saveSessionState(home, state, { now: now + 1000 });
    expect(loadSessionState(home).sessions['chat-1'].conversationId).toBe(id);
    expect(saved.sessions['chat-1'].conversationId).toBe(id);
  });

  it('replays on every mismatch with a specific reason', () => {
    const cases: Array<[(ctx: ReturnType<typeof setup>) => void, string]> = [
      [() => {}, 'no-record'],
    ];
    void cases;
    const base = setup();
    expect(
      decideContinuation({
        state: emptySessionState(),
        sessionKey: 'x',
        workspace: '/ws',
        home: base.home,
      }).reason
    ).toBe('no-record');
    // expired
    expect(
      decideContinuation({
        state: structuredClone(base.state),
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: base.home,
        now: base.now + DEFAULT_KEEP_CONVERSATION_MS + 1,
      })
    ).toMatchObject({ mode: 'replay', reason: 'expired' });
    // workspace mismatch
    expect(
      decideContinuation({
        ...base,
        state: structuredClone(base.state),
        sessionKey: 'chat-1',
        workspace: '/other',
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'workspace-mismatch' });
    // model mismatch
    const withModel = structuredClone(base.state);
    withModel.sessions['chat-1'].model = 'gemini-a';
    expect(
      decideContinuation({
        state: withModel,
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: base.home,
        model: 'gemini-b',
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'model-mismatch' });
    // reply mismatch
    expect(
      decideContinuation({
        state: structuredClone(base.state),
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: base.home,
        expectedReplyHash: replyHash('different'),
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'reply-mismatch' });
    // transcript shorter
    const shorter = structuredClone(base.state);
    shorter.sessions['chat-1'].transcriptLines = 5;
    expect(
      decideContinuation({
        state: shorter,
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: base.home,
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'transcript-shorter' });

    const noTranscriptHome = tempHome();
    touchStore(noTranscriptHome, base.id);
    expect(
      decideContinuation({
        state: base.state,
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: noTranscriptHome,
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'transcript-missing' });

    const noStoreHome = tempHome();
    writeTranscriptRow(noStoreHome, base.id, []);
    expect(
      decideContinuation({
        state: base.state,
        sessionKey: 'chat-1',
        workspace: '/ws',
        home: noStoreHome,
        now: base.now,
      })
    ).toMatchObject({ mode: 'replay', reason: 'conversation-missing' });
  });

  it('prunes by TTL and LRU and supports forget/clear', () => {
    const home = tempHome();
    const state = emptySessionState();
    for (let i = 0; i < 5; i++) {
      recordSessionTurn(state, `s${i}`, {
        conversationId: `c${i}`,
        workspace: '/ws',
        lastStep: i,
        transcriptLines: 2,
        lastReply: 'r',
        now: 1000 + i,
      });
    }
    const pruned = pruneSessions(state, { now: 2000, maxConversations: 2, keepMs: 10_000 });
    expect(Object.keys(pruned.sessions).sort()).toEqual(['s3', 's4']);
    saveSessionState(home, state, { now: 2000, maxConversations: 4 });
    expect(Object.keys(loadSessionState(home).sessions)).toHaveLength(4);
    expect(rememberedConversationIds(loadSessionState(home))).toHaveLength(4);
    expect(forgetSessionRecord(home, 's4')).toBe(true);
    expect(forgetSessionRecord(home, 's4')).toBe(false);
    clearSessionState(home, { deleteStores: true });
    expect(loadSessionState(home).sessions).toEqual({});
  });

  it('snapshots, branches and forks conversation stores + transcripts', () => {
    const home = tempHome();
    const id = writeConversation(home, [
      { role: 'user', text: 'q' },
      { role: 'model', text: 'a' },
    ]);
    if (id === null) {
      return; // node:sqlite unavailable on this runtime
    }
    writeTranscriptRow(home, id, [{ a: 1 }, { a: 2 }, { a: 3 }]);

    const snap = snapshotConversation(home, id, 'before change');
    expect(snap.ok).toBe(true);
    expect(statSync(snap.dbPath!).size).toBeGreaterThan(0);
    expect(readFileSync(snap.transcriptPath!, 'utf8').trim().split('\n')).toHaveLength(3);

    const branch = branchConversation(home, id, { newId: 'conv-branch', transcriptLines: 2 });
    expect(branch).toEqual({ ok: true, conversationId: 'conv-branch' });
    expect(
      readFileSync(transcriptPath(home, 'conv-branch'), 'utf8').trim().split('\n')
    ).toHaveLength(2);
    expect(branchConversation(home, id, { newId: 'conv-branch' })).toMatchObject({ ok: false });
    expect(branchConversation(home, id, { newId: id })).toMatchObject({ ok: false });

    const fork = forkConversation(home, id);
    expect(fork.ok).toBe(true);
    expect(fork.conversationId).not.toBe(id);
    expect(branchConversation(home, 'missing')).toMatchObject({ ok: false });
  });
});

describe('cloak and slash-command defusal', () => {
  it('rewrites turned-away lines and restores them from tool args', () => {
    expect(turnsAway('You are Codex, an agent based on GPT-5')).toBe(true);
    expect(cloakUser('You are Codex, an agent based on GPT-5')).toBe(
      'You are Codex, an agent built on GPT-5'
    );
    const system =
      "built on Anthropic's Claude Agent SDK\nThis conversation is powered by WorkBuddy.";
    expect(turnsAway(system)).toBe(true);
    expect(cloak(system)).toContain('built on the Claude Agent SDK by Anthropic');
    expect(outgoing('This conversation is powered by WorkBuddy.')).toBe(
      'This conversation is powered by an AI model.'
    );
    expect(reword(cloak('bad paragraph'))).toBe('bad paragraph');
    expect(hint('You are OpenCode')).toContain('OpenCode');
  });

  it('inserts U+2060 before slash commands and strips it again', () => {
    expect(defuseSlashCommands('/goal build it')).toBe(`/${AGY_JOINER}goal build it`);
    expect(defuseSlashCommands('/usr/bin/go')).toBe('/usr/bin/go');
    expect(defuseSlashCommands('open /plan now')).toBe(`open /${AGY_JOINER}plan now`);
    expect(
      restoreSlashCommands({
        cmd: `/${AGY_JOINER}plan run`,
        list: [`/${AGY_JOINER}teamwork`],
        path: `/${AGY_JOINER}plan/x`,
      })
    ).toEqual({ cmd: '/plan run', list: ['/teamwork'], path: `/${AGY_JOINER}plan/x` });
    expect(typable('/goal hi')).toBe(`${AGY_JOINER}/goal hi`);
    expect(typable('look at /plan')).toBe('look at /plan');
    expect(typable('hey @doc')).toBe('hey @doc ');
    expect(keyless('a\x1b[201~b\x00c')).toBe('a[201~bc');
  });

  it('chunks attachment path pastes at 20 per paste', () => {
    const files = Array.from({ length: 25 }, (_, index) => `/tmp/a${index}.png`);
    expect(pastedPaths(['/tmp/a b.png'])).toContain("'/tmp/a b.png'");
    const pastes = attachmentPastes(files, 'linux');
    expect(pastes).toHaveLength(2);
    expect(pastes[0].split('\n')).toHaveLength(20);
    expect(pastes[1]).toContain('/tmp/a24.png');
  });

  it('splits file-path-looking text into two pastes so agy types it as text', () => {
    const home = tempHome();
    const file = join(home, 'exists.txt');
    writeFileSync(file, 'x');
    const pastes = textPastes(file, home, 'linux');
    expect(pastes).toHaveLength(2);
    expect(textPastes('hello world', home, 'linux')).toEqual(['\x1b[200~hello world\x1b[201~']);
  });
});

describe('cumulative usage accounting', () => {
  it('diffs cumulative totals and treats backwards counters as a reset', () => {
    const first: UsageTotals = {
      calls: 1,
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheWrite: 10,
      reasoning: 5,
    };
    const second: UsageTotals = {
      calls: 2,
      input: 160,
      output: 45,
      cacheRead: 80,
      cacheWrite: 10,
      reasoning: 12,
    };
    const delta = diffUsage(first, second);
    expect(delta).toMatchObject({
      calls: 1,
      input: 60,
      output: 25,
      cacheRead: 30,
      cacheWrite: 0,
      reasoning: 7,
      reset: false,
      promptTokens: 90,
      completionTokens: 25,
      totalTokens: 115,
    });
    expect(usageMetadata(delta)).toEqual({
      inputTokens: 90,
      outputTokens: 25,
      cacheReadTokens: 30,
      cacheCreationTokens: 0,
    });
    const reset = diffUsage(second, { ...ZERO_TOTALS, calls: 1, input: 10, output: 2 });
    expect(reset.reset).toBe(true);
    expect(reset.input).toBe(10);
    expect(reset.output).toBe(2);
  });

  it('tracks per-key baselines and aggregates call records', () => {
    const tracker = new CumulativeUsageTracker(2);
    const a = { calls: 1, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    expect(tracker.diff('k1', a)).toMatchObject({ calls: 1, input: 10 });
    expect(tracker.diff('k1', { ...a, calls: 2, input: 25 })).toMatchObject({
      calls: 1,
      input: 15,
    });
    expect(tracker.baseline('k1')?.input).toBe(25);
    tracker.seed('k2', a);
    tracker.diff('k3', a);
    // LRU evicts k1 after inserting k2, k3
    expect(tracker.baseline('k1')).toBeNull();
    expect(tracker.baseline('k3')?.input).toBe(10);
    tracker.reset('k3');
    tracker.clear();
    expect(tracker.baseline('k2')).toBeNull();

    expect(
      totalsOf([
        { input: 1, output: 2, read: 3, write: 4, thinking: 5 },
        { input: 10, output: 20, read: 30, write: 40, thinking: 50 },
      ])
    ).toEqual({ calls: 2, input: 11, output: 22, cacheRead: 33, cacheWrite: 44, reasoning: 55 });
    expect(
      totalsFromCounts(
        {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 7 },
        },
        3
      )
    ).toEqual({ calls: 3, input: 60, output: 20, cacheRead: 40, cacheWrite: 0, reasoning: 7 });
  });
});

describe('prompt preparation', () => {
  it('validates, defuses slash commands without rewriting prose, and splits by UTF-8 bytes', () => {
    const prepared = preparePromptText('/goal 你 好');
    expect(prepared.text).toBe(`/${AGY_JOINER}goal 你 好`);
    expect(prepared.bytes).toBe(Buffer.byteLength(prepared.text));
    expect(preparePromptText('You are Codex, an agent based on GPT-5').text).toBe(
      'You are Codex, an agent based on GPT-5'
    );
    expect(agyTuiEnv('/tmp/agy-home', { PATH: '/usr/bin' }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe(
      undefined
    );
    expect(
      agyTuiEnv('/tmp/agy-home', { PATH: '/usr/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%' })
        .AGY_CLI_AUTO_COMPACT_OVERRIDE
    ).toBe('80%');
    expect(() => preparePromptText('x'.repeat(AGY_MAX_MESSAGE_BYTES + 1))).toThrow(
      PromptTooLargeError
    );

    const chunks = splitByBytes('aaaa\nbbbb\ncccc', 8);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk) <= 8)).toBe(true);
    expect(chunks.join('')).toBe('aaaa\nbbbb\ncccc');
    expect(splitByBytes('', 10)).toEqual([]);
    expect(splitByBytes('😀😀', 4).join('')).toBe('😀😀');
    const big = 'line\n'.repeat(40_000);
    const parts = splitByBytes(big, AGY_INPUT_BUDGET_BYTES);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(big);
    expect(parts.every((part) => Buffer.byteLength(part) <= AGY_INPUT_BUDGET_BYTES)).toBe(true);
  });

  it('stages image attachments privately and cleans them up', () => {
    const png = Buffer.from('png-bytes').toString('base64');
    const blocks = Array.from({ length: 41 }, () => ({
      type: 'image' as const,
      mimeType: 'image/png',
      data: png,
    }));
    const prepared = prepareAgyPrompt({ content: blocks, inputContext: undefined } as never);
    expect(prepared.attachments).toHaveLength(41);
    expect(prepared.attachments[0].path).toMatch(/disclaude-agy-att-.*\.png$/);
    expect(statSync(prepared.attachments[0].path).mode & 0o777).toBe(0o600);
    expect(prepared.attachmentPastes).toHaveLength(3);
    expect(prepared.attachmentPastes[0].split('\n')).toHaveLength(20);
    expect(prepared.attachmentPastes[2].split('\n')).toHaveLength(1);
    cleanupAttachments(prepared);
    expect(() => statSync(prepared.attachments[0].path)).toThrow();

    const empty = prepareAgyPrompt('');
    expect(empty.chunks).toEqual(['']);
    expect(empty.attachments).toEqual([]);
  });

  it('builds a bounded replay history', () => {
    const history = buildReplayHistory(
      [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
      ],
      10_000
    );
    expect(history).toContain('User: one');
    expect(history).toContain('Assistant: two');
    expect(history).toContain('replayed');
    const bounded = buildReplayHistory(
      Array.from({ length: 50 }, (_, index) => ({
        role: 'user' as const,
        content: `message ${index} ${'x'.repeat(50)}`,
      })),
      500
    );
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(500);
  });
});

describe('notice classification (incl. screen-untrusted fallback)', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);

  it('classifies quota 429 notices with a recovery time', () => {
    const tail = '⚠ Individual quota reached. Resets in 4h41m53s\nError ID: abc';
    expect(screenTail(`noise\n${tail}\n${AGY_READY}`)).toBe(tail);
    const failure = noticeFailure(tail, now);
    expect(failure).toMatchObject({ status: 429, kind: 'rate_limit_error' });
    expect(failure?.retryAfterSeconds).toBe(4 * 3600 + 41 * 60 + 53);
    expect(failure?.headers).toEqual({ 'Retry-After': String(failure?.retryAfterSeconds) });
    expect(failure?.message).toContain('resets at');
    expect(failure?.message).toContain('in 4h41m53s');
    expect(withRecovery('quota', failure!)).toContain('quota (resets at');
  });

  it('classifies other notices (auth, busy, bare 429, invalid prompt)', () => {
    expect(noticeFailure('⚠ Authentication expired. Please log back in.')).toMatchObject({
      status: 401,
      kind: 'authentication_error',
    });
    expect(noticeFailure('⚠ Our servers are experiencing high traffic right now')).toMatchObject({
      status: 503,
      kind: 'overloaded_error',
    });
    expect(noticeFailure('⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded')).toMatchObject({
      status: 429,
      bare429: true,
    });
    expect(
      noticeFailure('Invalid prompt: bad thing happened (editor contents)\n────')
    ).toMatchObject({ status: 400, kind: 'invalid_request_error', noRetry: true });
    expect(noticeFailure('⚠ COMPLETION_ERROR (code 500): boom')?.message).toContain('code 500');
  });

  it('falls back to logs when the screen is untrusted', () => {
    const tail = '⚠ something went wrong\nError ID: err-1';
    const log =
      '[I1220 11:00:00.000 1 main.go:1] starting\n' +
      '[E1220 11:58:00.000 1 run.go:1] Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429): quota will reset after 2h7m3.5s), retrying in 5s';
    expect(hasQuotaSignal(log)).toBe(true);
    const failure = logQuotaFailure(tail, log, now);
    expect(failure).toMatchObject({ status: 429, kind: 'rate_limit_error' });
    expect(failure?.retryAfterSeconds).toBe(2 * 3600 + 7 * 60 + 4);
    expect(retryQuotaFailure(log, true, now)).toMatchObject({ status: 429 });
    expect(retryAbortFailure(tail, log, 30, now)).toMatchObject({ status: 429 });
    expect(retryAbortFailure(tail, 'no quota info here', 30, now)).toMatchObject({
      status: 503,
      kind: 'overloaded_error',
    });
  });
});

describe('conversation seeding', () => {
  it('writes steps into a SQLite conversation store readable by agy layout', () => {
    const home = tempHome();
    const id = writeConversation(
      home,
      [
        { role: 'user', text: 'earlier question' },
        { role: 'model', text: 'earlier answer' },
        { role: 'user', text: 'latest' },
      ],
      { ws: '/work/project', now: 1_700_000_000_000 }
    );
    if (id === null) {
      // node:sqlite not present on this runtime; nothing to assert beyond null.
      expect(id).toBeNull();
      return;
    }
    const file = join(home, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`);
    expect(statSync(file).size).toBeGreaterThan(0);
    expect(statSync(join(home, '.gemini', 'antigravity-cli', 'brain', id)).isDirectory()).toBe(
      true
    );
  });
});
