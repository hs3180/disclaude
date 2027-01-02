import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentMessage, UserInput } from '../../types.js';
import { CODEX_RESUME_TIMEOUT_CAP, CodexAgentProvider } from './provider.js';

/**
 * Issue #5801: a Codex thread whose `thread/resume` keeps timing out used to
 * cost every later message of the same session its full 30s wait. The provider
 * counts consecutive resume timeouts per thread; at CODEX_RESUME_TIMEOUT_CAP it
 * fails fast with a /reset hint instead of resuming again (no app-server spawn),
 * and /reset (forgetSession) or a successful resume clears the count.
 */
const TIMEOUT_MS = 150;
const SESSION = 'resume-5801';
const THREAD = 'resume-thread-5801';
const owned: Array<{ provider: CodexAgentProvider; dir: string }> = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-resume-5801-'));
  const home = join(dir, 'home'), bin = join(dir, 'bin');
  mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(home, 'auth.json'), '{}');
  const binary = join(bin, 'codex');
  writeFileSync(binary, `#!${process.execPath}
const fs=require('node:fs'),p=require('node:path');
const file=name=>p.join(process.env.CODEX_HOME,name),send=m=>console.log(JSON.stringify(m));
const threadId=${JSON.stringify(THREAD)};
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize'){fs.appendFileSync(file('rpc'),'initialize\\n');send({id:m.id,result:{}});}
 else if(m.method==='thread/start'){fs.appendFileSync(file('rpc'),'thread/start\\n');send({id:m.id,result:{thread:{id:threadId}}});}
 else if(m.method==='thread/resume'){
  fs.appendFileSync(file('rpc'),'thread/resume '+m.params.threadId+'\\n');
  // 'ok' answers; anything else (default 'hang') never answers so the transport times out.
  if(fs.existsSync(file('resume-mode'))&&fs.readFileSync(file('resume-mode'),'utf8').trim()==='ok')send({id:m.id,result:{thread:{id:threadId}}});
 }
 else if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'turn-1'}}});
  send({method:'item/completed',params:{threadId,turnId:'turn-1',item:{id:'reply-1',type:'agentMessage',text:'resumed'}}});
  send({method:'turn/completed',params:{threadId,turn:{id:'turn-1',status:'completed'}}});
 }
 else if(m.method==='turn/interrupt')send({id:m.id,result:{}});
});
`);
  chmodSync(binary, 0o755);
  const provider = new CodexAgentProvider({ transport: 'app-server', model: 'gpt-6-luna', builtinsDir: dir, requestTimeoutMs: TIMEOUT_MS,
    env: { PATH: bin, CODEX_HOME: home, CODEX_REASONING_EFFORT: '' } });
  const resource = { provider, dir }; owned.push(resource);
  const run = () => provider.queryStream((async function* (): AsyncGenerator<UserInput> {
    yield { role: 'user', content: 'Continue the conversation', correlation: { runId: 'resume-run', chatId: 'resume-chat', sourceMessageId: 'resume-source', traceId: 'resume-trace' } };
  })(), { sessionKey: SESSION, settingSources: [] });
  const collect = async (): Promise<AgentMessage[]> => {
    const messages: AgentMessage[] = [];
    for await (const message of run().iterator) { messages.push(message); }
    return messages;
  };
  const rpc = (): string[] => {
    try { return readFileSync(join(home, 'rpc'), 'utf8').trim().split('\n'); } catch { return []; }
  };
  return {
    ...resource, collect, rpc,
    resumes: () => rpc().filter(line => line.startsWith('thread/resume')).length,
    errorOf: (messages: AgentMessage[]) => {
      const error = messages.find(message => message.type === 'error');
      expect(error).toBeDefined();
      return { content: String(error?.content), kind: String(error?.metadata?.error?.kind) };
    },
    setResumeMode: (mode: 'ok' | 'hang') => writeFileSync(join(home, 'resume-mode'), mode),
  };
}

afterEach(() => {
  for (const resource of owned.splice(0)) { resource.provider.dispose(); rmSync(resource.dir, { recursive: true, force: true }); }
});

describe('Codex thread/resume timeout bound (#5801)', () => {
  it('stops resuming after the cap and fails fast with a /reset hint until the session is reset', async () => {
    const fx = fixture();
    // First message founds the thread; every later message resumes it.
    expect((await fx.collect()).some(message => message.type === 'result')).toBe(true);
    expect(fx.resumes()).toBe(0);

    for (let attempt = 1; attempt <= CODEX_RESUME_TIMEOUT_CAP; attempt++) {
      const before = fx.rpc().length;
      const error = fx.errorOf(await fx.collect());
      expect(fx.resumes()).toBe(attempt);
      expect(error.kind).toBe('CodexAppServerRequestTimeoutError');
      expect(error.content).toContain(`第 ${attempt}/${CODEX_RESUME_TIMEOUT_CAP} 次`);
      expect(error.content).toContain('/reset');
      // The last tolerated timeout announces the stop; earlier ones only suggest /reset.
      expect(error.content).toContain(attempt < CODEX_RESUME_TIMEOUT_CAP ? '若再次超时' : '该线程已不再自动恢复');
      expect(fx.rpc().slice(before)).toContain('initialize');
    }

    // Past the cap: no resume, no app-server process at all, no timeout wait.
    const beforeAbandon = fx.rpc();
    const startedAt = Date.now();
    const abandoned = fx.errorOf(await fx.collect());
    expect(Date.now() - startedAt).toBeLessThan(TIMEOUT_MS);
    expect(fx.rpc()).toEqual(beforeAbandon);
    expect(abandoned.kind).toBe('CodexThreadResumeAbandonedError');
    expect(abandoned.content).toContain(THREAD);
    expect(abandoned.content).toContain(`${CODEX_RESUME_TIMEOUT_CAP} times`);
    expect(abandoned.content).toContain('请发送 /reset 新建会话后重发');
    // A second message past the cap fails fast as well — the thread is not retried behind the user's back.
    expect(fx.errorOf(await fx.collect()).kind).toBe('CodexThreadResumeAbandonedError');
    expect(fx.rpc()).toEqual(beforeAbandon);

    // /reset (forgetSession) clears both the thread id and the timeout count.
    fx.provider.forgetSession(SESSION);
    const fresh = await fx.collect();
    expect(fresh.some(message => message.type === 'result')).toBe(true);
    expect(fx.rpc().slice(beforeAbandon.length)).toContain('thread/start');
    expect(fx.resumes()).toBe(CODEX_RESUME_TIMEOUT_CAP);
  });

  it('clears the count after a successful resume so one stall never abandons a healthy thread', async () => {
    const fx = fixture();
    await fx.collect();
    fx.errorOf(await fx.collect());            // timeout #1
    fx.setResumeMode('ok');
    expect((await fx.collect()).some(message => message.type === 'result')).toBe(true);
    fx.setResumeMode('hang');
    const again = fx.errorOf(await fx.collect());
    expect(again.kind).toBe('CodexAppServerRequestTimeoutError');
    expect(again.content).toContain(`第 1/${CODEX_RESUME_TIMEOUT_CAP} 次`);
    expect(fx.resumes()).toBe(3);
  });
});
