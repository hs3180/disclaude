/**
 * Minimal pty host for driving agy's interactive TUI (Issue #5807, stage 2).
 *
 * agy draws a terminal UI and reads keystrokes; it must run on a pty whose
 * window size is set. Node has no built-in pty, so this spawns a tiny
 * python3 relay (`pty.fork`): the child gets the pty as its terminal, bytes
 * from the pty are forwarded to our stdout callback, and bytes written to
 * our stdin are forwarded into the pty. Killing the relay forwards SIGTERM to
 * agy and reaps it.
 *
 * On Windows (no pty in python's standard library either), callers use the
 * headless stream-json fallback instead.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export const PTY_HELPER_SOURCE = [
  'import os, pty, sys, signal, struct, fcntl, termios, select, errno',
  'rows = int(os.environ.get("AGY_PTY_ROWS", "60") or 60)',
  'cols = int(os.environ.get("AGY_PTY_COLS", "240") or 240)',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  '    try:',
  '        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  '    except Exception:',
  '        pass',
  '    try:',
  '        os.execvpe(sys.argv[1], sys.argv[1:], os.environ)',
  '    except Exception as e:',
  '        sys.stderr.write(str(e) + "\\n")',
  '        sys.stderr.flush()',
  '        os._exit(127)',
  'try:',
  '    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  'except Exception:',
  '    pass',
  'status = {"code": None}',
  'def stop(signum, frame):',
  '    try:',
  '        os.kill(pid, signal.SIGTERM)',
  '    except Exception:',
  '        pass',
  'signal.signal(signal.SIGTERM, stop)',
  'signal.signal(signal.SIGINT, stop)',
  'first = sys.argv[1].split("/")[-1]',
  'stdin_fd = sys.stdin.fileno()',
  'try:',
  '    os.set_blocking(stdin_fd, False)',
  'except Exception:',
  '    pass',
  'out = sys.stdout.buffer',
  'stdin_open = True',
  'while True:',
  '    watch = [fd] + ([stdin_fd] if stdin_open else [])',
  '    try:',
  '        r, _, _ = select.select(watch, [], [], 0.2)',
  '    except Exception:',
  '        break',
  '    if fd in r:',
  '        try:',
  '            data = os.read(fd, 65536)',
  '        except OSError as e:',
  '            if e.errno == errno.EIO:',
  '                break',
  '            data = b""',
  '        if not data:',
  '            break',
  '        try:',
  '            out.write(data)',
  '            out.flush()',
  '        except Exception:',
  '            pass',
  '    if stdin_open and stdin_fd in r:',
  '        try:',
  '            data = os.read(stdin_fd, 65536)',
  '        except OSError:',
  '            data = b""',
  '        if not data:',
  '            stdin_open = False',
  '        else:',
  '            try:',
  '                os.write(fd, data)',
  '            except Exception:',
  '                pass',
  'try:',
  '    os.close(fd)',
  'except Exception:',
  '    pass',
  'try:',
  '    _, status = os.waitpid(pid, 0)',
  'except Exception:',
  '    status = 0',
  'sys.stdout.flush()',
  'if os.WIFEXITED(status):',
  '    sys.exit(os.WEXITSTATUS(status))',
  'if os.WIFSIGNALED(status):',
  '    sys.exit(128 + os.WTERMSIG(status))',
  'sys.exit(0)',
].join('\n');

export interface PtySpawnOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols?: number;
  rows?: number;
  python?: string;
  onData: (data: Buffer) => void;
  onExit: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
}

export interface PtyProcess {
  readonly pid: number | undefined;
  write(data: string | Buffer): void;
  kill(signal?: NodeJS.Signals): void;
  readonly exited: boolean;
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export function ptyAvailable(): boolean {
  return process.platform !== 'win32';
}

/** Spawn a command attached to a new pty, relayed through python3. */
export function spawnPty(options: PtySpawnOptions): PtyProcess {
  const python = options.python ?? 'python3';
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    AGY_PTY_COLS: String(options.cols ?? 240),
    AGY_PTY_ROWS: String(options.rows ?? 60),
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(python, ['-c', PTY_HELPER_SOURCE, options.binary, ...options.args], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    throw error;
  }
  let exited = false;
  let stderrTail = '';
  let resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      resolveExit = resolve;
    }
  );
  const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
    if (exited) {
      return;
    }
    exited = true;
    resolveExit({ code, signal });
    const failure = error ?? (stderrTail ? new Error(stderrTail.trim()) : undefined);
    options.onExit({ code, signal, ...(failure ? { error: failure } : {}) });
  };
  child.stdout.on('data', (chunk: Buffer) => {
    options.onData(chunk);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });
  child.on('error', (error) => {
    finish(null, null, error);
  });
  child.on('close', (code, signal) => {
    finish(code, signal);
  });
  child.stdin.on('error', () => {
    /* EPIPE when the child already exited */
  });
  return {
    get pid() {
      return child.pid;
    },
    get exited() {
      return exited;
    },
    exitPromise,
    write(data: string | Buffer) {
      if (exited || child.stdin.destroyed) {
        return;
      }
      try {
        child.stdin.write(data);
      } catch {
        /* ignore */
      }
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      if (exited) {
        return;
      }
      try {
        if (child.pid && process.platform !== 'win32') {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* ignore */
        }
      }
    },
  };
}
