import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JupyterDiagnosticError, type DatalayerJupyterClient } from '@disclaude/core/jupyter';
import { SkillsRegistry } from '../../../core/src/skills/skills-registry.js';
import {
  parseNotebookOptions,
  runNotebookCommand,
  withNotebookLock,
  type NotebookCLIConnection,
} from './cli.js';
import { DatalayerRunStore } from './datalayer-run-store.js';
import { JupyterProjectConfigStore } from './project-config-store.js';
import { notebookIdentifier } from './notebook-tools.js';

const roots: string[] = [];
const root = () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'disclaude-jupyter-cli-'))
  );
  roots.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of roots.splice(0)) {
    fs.rmSync(directory, { recursive: true });
  }
});
const { signal } = new AbortController();
const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../../../../', import.meta.url));

function connection() {
  const doc = { documentId: 'document-1', close: vi.fn() };
  const client = {
    openDocument: vi.fn(() => Promise.resolve(doc)),
    documentPath: vi.fn(() => Promise.resolve('research.ipynb')),
    interruptKernel: vi.fn((kernelId: string) =>
      Promise.resolve({ kernelId, state: 'accepted', executionState: 'unknown', httpStatus: 204 })
    ),
    probeRuntime: vi.fn((kernelId: string) => Promise.resolve({
      schema: 'disclaude.jupyter-runtime.v1', host: { state: 'available', id: `sha256:${'a'.repeat(64)}` },
      gpus: { state: 'available', uuids: [`GPU-${'b'.repeat(8)}-aaaa-aaaa-aaaa-${'c'.repeat(12)}`] }, kernelId,
    })),
    response: vi.fn((_route: string, _method = 'GET', _body?: Record<string, unknown>) =>
      Promise.resolve(new Response('{}', { status: 404 }))
    ),
    json: vi.fn((_route: string, _method = 'GET', _body?: Record<string, unknown>) =>
      Promise.resolve({})
    ),
    notebookEntry: () => 'https://remote.invalid/lab/tree/research.ipynb',
  };
  const resolve = vi.fn(() =>
    Promise.resolve({
      client: client as unknown as DatalayerJupyterClient,
      connectionId: 'configured',
      namespace: 'endpoint-fingerprint',
    })
  );
  return { client, doc, resolve };
}

describe('Optional Jupyter CLI boundary', () => {
  it('rejects a truncated hash before credentials, RTC or execution requests', async () => {
    const f = connection();
    await expect(runNotebookCommand(parseNotebookOptions(['execute', '--project-dir', root(), '--input-file', '-']),
      f.resolve, signal, () => JSON.stringify({ notebookId: 'owned', cellId: 'owned', runId: 'owned',
        expectedSourceHash: '123456789abc' }))).rejects.toMatchObject({ diagnostic: { layer: 'cas', code: 'invalid_source_hash', outcome: 'not-submitted' } });
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.client.openDocument).not.toHaveBeenCalled();
  });
  it('publishes canonical error output fields and bounded traceback policy in tools', async () => {
    const f = connection();
    const tools = await runNotebookCommand(parseNotebookOptions(['tools', '--project-dir', root()]), f.resolve, signal) as
      Array<{ command: string; outputSchema?: { description?: string } }>;
    for (const command of ['read-cell', 'describe', 'status']) {
      const description = tools.find(tool => tool.command === command)?.outputSchema?.description;
      expect(description).toContain('ename:string'); expect(description).toContain('traceback:string[]');
      expect(description).toContain('8000 total'); expect(description).toContain('deprecated aliases');
    }
    expect(f.resolve).not.toHaveBeenCalled();
  });
  it('reconciles an empty Project without credentials or an input file', async () => {
    const f = connection();
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['reconcile', '--project-dir', root()]),
        f.resolve,
        signal
      )
    ).toEqual({ state: 'reconciled', runs: [] });
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('probes only an explicitly selected existing kernel without opening RTC', async () => {
    const directory = root();
    const f = connection();
    const result = await runNotebookCommand(parseNotebookOptions(['runtime-probe', '--project-dir', directory, '--input-file', '-']),
      f.resolve, signal, () => JSON.stringify({ kernelId: 'selected-kernel' }));
    expect(result).toMatchObject({ schema: 'disclaude.jupyter-runtime.v1', gpus: { state: 'available' } });
    expect(f.client.probeRuntime).toHaveBeenCalledExactlyOnceWith('selected-kernel', signal);
    expect(f.client.openDocument).not.toHaveBeenCalled();
  });

  it.each([{}, { kernelId: '../other' }, { kernelId: 'kernel', code: 'arbitrary' }])('rejects custom or unsafe probe input before connection: %s', async (input) => {
    const f = connection();
    await expect(runNotebookCommand(parseNotebookOptions(['runtime-probe', '--project-dir', root(), '--input-file', '-']),
      f.resolve, signal, () => JSON.stringify(input))).rejects.toThrow('runtime probe');
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('publishes the interrupt target alternatives without requiring credentials', async () => {
    const f = connection();
    const commands = (await runNotebookCommand(
      parseNotebookOptions(['tools', '--project-dir', root()]),
      f.resolve,
      signal
    )) as Array<{ command: string; inputSchema: Record<string, unknown> }>;
    expect(commands.find((entry) => entry.command === 'interrupt')?.inputSchema).toMatchObject({
      anyOf: [{ required: ['kernelId'] }, { required: ['notebookId'] }],
      additionalProperties: false,
    });
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('lists every command except itself with one JSON input schema each', async () => {
    const f = connection();
    const entries = (await runNotebookCommand(
      parseNotebookOptions(['tools', '--project-dir', root()]),
      f.resolve,
      signal
    )) as Array<{
      command: string;
      inputSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    }>;
    // Regression lock (#5321): the whole command surface, lifecycle included,
    // is discoverable from tools output alone, in one JSON input style.
    expect(entries.map((entry) => entry.command)).toEqual([
      'list', 'describe', 'read-cell', 'insert-cell', 'edit-cell', 'move-cell',
      'delete-cell', 'execute', 'status', 'reconcile', 'stop', 'observe-image',
      'import-file', 'download-report', 'export',
      'check', 'link', 'create', 'unlink', 'interrupt', 'runtime-probe', 'wait-execution',
    ]);
    for (const entry of entries) {
      expect(entry.inputSchema.type).toBe('object');
      expect(entry.inputSchema.additionalProperties).toBe(false);
    }
    const lifecycleSchema = entries.find((entry) => entry.command === 'create')?.inputSchema;
    for (const command of ['link', 'create', 'unlink']) {
      expect(entries.find((entry) => entry.command === command)?.inputSchema).toEqual(lifecycleSchema);
    }
    expect(lifecycleSchema).toMatchObject({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    });
    expect(entries.find((entry) => entry.command === 'check')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    });
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('publishes the phantom first cell, FIFO execute ordering and Project-relative filePath contracts in tools', async () => {
    const f = connection();
    const entries = (await runNotebookCommand(
      parseNotebookOptions(['tools', '--project-dir', root()]),
      f.resolve,
      signal
    )) as Array<{
      command: string;
      description: string;
      inputSchema: { properties: { filePath?: { description?: string } } };
    }>;
    expect(entries.find((entry) => entry.command === 'describe')?.description)
      .toContain('RTC-seeded phantom empty code cell');
    expect(entries.find((entry) => entry.command === 'describe')?.description)
      .toContain('SHA-256 of the empty string');
    expect(entries.find((entry) => entry.command === 'describe')?.description)
      .toContain('removedSeedCellId');
    const execute = entries.find((entry) => entry.command === 'execute')?.description;
    expect(execute).toContain('submission order');
    expect(execute).toContain('per-kernel FIFO queue');
    expect(execute).toContain('superseded');
    expect(entries.find((entry) => entry.command === 'import-file')?.inputSchema.properties.filePath?.description)
      .toContain('Project-relative');
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('locks the documented contracts in the Skill and module READMEs', () => {
    const skillReadme = fs.readFileSync(path.join(repository, 'skills/jupyter/README.md'), 'utf8');
    const skill = fs.readFileSync(path.join(repository, 'skills/jupyter/SKILL.md'), 'utf8');
    const moduleReadme = fs.readFileSync(path.join(repository, 'packages/service/src/jupyter/README.md'), 'utf8');
    for (const document of [skillReadme, skill]) {
      expect(document).toContain('phantom empty code cell');
      expect(document).toContain('removedSeedCellId');
      expect(document).toContain('e3b0c442');
      expect(document).toContain('per-kernel FIFO');
      expect(document).toContain('Project-relative');
      expect(document).toContain('{"path"');
    }
    // Lifecycle commands are documented in the unified JSON input style.
    expect(skillReadme).toContain('`--path` is the shorthand');
    expect(skill).toContain('`--path` is the shorthand');
    expect(moduleReadme).toContain('every command except itself');
  });

  it('runs link/create/unlink through the unified JSON input like every other command', async () => {
    const directory = root();
    const f = connection();
    const linked = await runNotebookCommand(
      parseNotebookOptions(['link', '--input-file', '-', '--project-dir', directory]),
      f.resolve,
      signal,
      () => '{"path":"research.ipynb"}'
    );
    expect(linked).toMatchObject({ documentId: 'document-1', serverNamespace: 'endpoint-fingerprint' });
    expect(f.doc.close).toHaveBeenCalledOnce();
    f.resolve.mockClear();
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['unlink', '--input-file', '-', '--project-dir', directory]),
        f.resolve,
        signal,
        () => '{"path":"research.ipynb"}'
      )
    ).toEqual({ removed: true });
    expect(f.resolve).not.toHaveBeenCalled();
    await runNotebookCommand(
      parseNotebookOptions(['create', '--input-file', '-', '--project-dir', directory]),
      f.resolve,
      signal,
      () => '{"path":"research.ipynb"}'
    );
    expect(f.client.json).toHaveBeenCalledWith(
      'api/contents/research.ipynb',
      'PUT',
      expect.objectContaining({ type: 'notebook' })
    );
  });

  it.each([
    ['{"path":123}'],
    ['{"other":true}'],
    ['{}'],
    ['[]'],
    ['{"path":"../other.ipynb"}'],
  ])('rejects lifecycle JSON input that does not match the published schema: %s', async (raw) => {
    const f = connection();
    await expect(
      runNotebookCommand(
        parseNotebookOptions(['link', '--input-file', '-', '--project-dir', root()]),
        f.resolve,
        signal,
        () => raw
      )
    ).rejects.toThrow(/lifecycle command input|relative Notebook path/);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('interrupts an explicit kernel with no Notebook reference, run ID, journal or RTC', async () => {
    const directory = root();
    const f = connection();
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['interrupt', '--project-dir', directory, '--input-file', '-']),
        f.resolve,
        signal,
        () => JSON.stringify({ kernelId: 'selected-kernel' })
      )
    ).toMatchObject({ kernelId: 'selected-kernel', state: 'accepted', executionState: 'unknown' });
    expect(f.client.interruptKernel).toHaveBeenCalledExactlyOnceWith('selected-kernel', signal);
    expect(f.client.openDocument).not.toHaveBeenCalled();
    expect(f.client.json).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(directory, '.jupyter', 'datalayer-runs.json'))).toBe(false);
    expect(fs.existsSync(path.join(directory, '.jupyter', 'config.json'))).toBe(false);
  });

  it.each([
    [[], undefined, 'missing_kernel'],
    [
      [
        { path: 'research.ipynb', kernel: { id: 'a' } },
        { path: 'research.ipynb', kernel: { id: 'b' } },
      ],
      undefined,
      'ambiguous_binding',
    ],
    [
      [
        { path: 'research.ipynb', kernel: { id: 'a' } },
        { path: 'other.ipynb', kernel: { id: 'a' } },
      ],
      undefined,
      'shared_kernel',
    ],
    [[{ path: 'research.ipynb', kernel: { id: 'new' } }], 'original', 'binding_changed'],
  ])('refuses unsafe existing Notebook bindings: %s', async (sessions, kernelId, state) => {
    const directory = root();
    const f = connection();
    const ref = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    new JupyterProjectConfigStore(directory).linkNotebook(ref);
    f.client.json.mockResolvedValue(sessions);
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['interrupt', '--project-dir', directory, '--input-file', '-']),
        f.resolve,
        signal,
        () =>
          JSON.stringify({ notebookId: notebookIdentifier(ref), ...(kernelId ? { kernelId } : {}) })
      )
    ).toMatchObject({ state, executionState: 'unknown' });
    expect(f.client.interruptKernel).not.toHaveBeenCalled();
    expect(f.client.openDocument).not.toHaveBeenCalled();
    expect(f.client.json).toHaveBeenCalledExactlyOnceWith('api/sessions');
  });

  it('resolves an exclusively bound existing Notebook without opening RTC or starting a kernel', async () => {
    const directory = root();
    const f = connection();
    const ref = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    new JupyterProjectConfigStore(directory).linkNotebook(ref);
    f.client.json.mockResolvedValue([{ path: 'research.ipynb', kernel: { id: 'busy-kernel' } }]);
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['interrupt', '--project-dir', directory, '--input-file', '-']),
        f.resolve,
        signal,
        () => JSON.stringify({ notebookId: notebookIdentifier(ref) })
      )
    ).toMatchObject({ kernelId: 'busy-kernel', state: 'accepted', executionState: 'unknown' });
    expect(f.client.interruptKernel).toHaveBeenCalledExactlyOnceWith('busy-kernel', signal);
    expect(f.client.openDocument).not.toHaveBeenCalled();
    expect(f.client.json).toHaveBeenCalledExactlyOnceWith('api/sessions');
  });

  it('refuses a moved document and does not update the Project binding or select its new kernel', async () => {
    const directory = root();
    const f = connection();
    const ref = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    const store = new JupyterProjectConfigStore(directory);
    store.linkNotebook(ref);
    f.client.documentPath.mockResolvedValue('moved.ipynb');
    expect(
      await runNotebookCommand(
        parseNotebookOptions(['interrupt', '--project-dir', directory, '--input-file', '-']),
        f.resolve,
        signal,
        () => JSON.stringify({ notebookId: notebookIdentifier(ref) })
      )
    ).toMatchObject({ state: 'notebook_moved' });
    expect(f.client.json).not.toHaveBeenCalled();
    expect(f.client.interruptKernel).not.toHaveBeenCalled();
    expect(store.listNotebookReferences()).toMatchObject({ ok: true, data: [ref] });
  });

  it.each([{}, { runId: 'old', kernelId: 'kernel' }, { kernelId: '../other' }, { notebookId: '' }])(
    'rejects invalid interrupt input before connection',
    async (input) => {
      const f = connection();
      await expect(
        runNotebookCommand(
          parseNotebookOptions(['interrupt', '--project-dir', root(), '--input-file', '-']),
          f.resolve,
          signal,
          () => JSON.stringify(input)
        )
      ).rejects.toThrow('interrupt');
      expect(f.resolve).not.toHaveBeenCalled();
    }
  );

  it('discovers the shipped Skill using the existing registry', () => {
    const resolution = new SkillsRegistry([{ kind: 'builtin', root: repository }]).resolve();
    expect(resolution.skills.find((skill) => skill.name === 'jupyter')).toMatchObject({
      reference: 'skills/jupyter/SKILL.md',
    });
    expect(resolution.diagnostics.filter((d) => d.name === 'jupyter')).toEqual([]);
  });

  it('rejects unknown, repeated, conflicting and misapplied options', () => {
    for (const args of [
      ['list', '--unknown', 'x'],
      ['list', '--interactive', '--no-interactive'],
      ['check', '--password-env', 'P', '--token-env', 'T'],
      ['link'],
      ['list', '--path', 'x.ipynb'],
      ['check', '--input-file', '-'],
      ['status', '--input-file', '-', '--input-file', 'x'],
      ['link', '--path', 'x.ipynb', '--input-file', '-'],
      ['create', '--input-file', '-', '--path', 'x.ipynb'],
    ]) {
      expect(() => parseNotebookOptions(args)).toThrow();
    }
    expect(parseNotebookOptions(['status', '--input-file', '-', '--no-interactive'])).toMatchObject(
      { command: 'status', inputFile: '-', interactive: false }
    );
    expect(parseNotebookOptions(['link', '--input-file', '-', '--no-interactive'])).toMatchObject(
      { command: 'link', inputFile: '-', interactive: false }
    );
    expect(parseNotebookOptions(['unlink', '--path', 'x.ipynb'])).toMatchObject({
      command: 'unlink',
      contentPath: 'x.ipynb',
    });
  });

  it('lists schemas and references without reading credentials, creating files or connecting', async () => {
    const directory = root();
    const resolved = vi.fn(() => {
      throw new Error('must not resolve credentials');
    });
    for (const command of ['tools', 'list']) {
      const data = await runNotebookCommand(
        parseNotebookOptions([command, '--project-dir', directory]),
        resolved,
        signal
      );
      expect(data).toBeDefined();
    }
    expect(resolved).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual([]);
    await expect(
      runNotebookCommand(
        parseNotebookOptions(['list', '--project-dir', directory, '--input-file', '-']),
        resolved,
        signal,
        () => '{"unexpected":true}'
      )
    ).rejects.toThrow('Invalid Notebook command input');
  });

  it.each(['research.ipynb', 'research/nested.ipynb'])(
    'links a stable remote identity without creating parent directories: %s',
    async (contentPath) => {
      const directory = root();
      const f = connection();
      const linked = await runNotebookCommand(
        parseNotebookOptions(['link', '--path', contentPath, '--project-dir', directory]),
        f.resolve,
        signal
      );
      expect(linked).toMatchObject({
        documentId: 'document-1',
        serverNamespace: 'endpoint-fingerprint',
      });
      expect(f.doc.close).toHaveBeenCalledOnce();
      expect(f.client.response).not.toHaveBeenCalled();
      expect(f.client.json).not.toHaveBeenCalled();
      f.resolve.mockClear();
      expect(
        await runNotebookCommand(
          parseNotebookOptions(['unlink', '--path', contentPath, '--project-dir', directory]),
          f.resolve,
          signal
        )
      ).toEqual({ removed: true });
      expect(f.resolve).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(directory, '.jupyter', 'cli.lock'))).toBe(false);
    }
  );

  it('creates only the selected remote path and refuses a subsequent overwrite', async () => {
    const directory = root();
    const f = connection();
    const options = parseNotebookOptions([
      'create',
      '--path',
      'research.ipynb',
      '--project-dir',
      directory,
    ]);
    await runNotebookCommand(options, f.resolve, signal);
    expect(f.client.json).toHaveBeenCalledWith(
      'api/contents/research.ipynb',
      'PUT',
      expect.objectContaining({ type: 'notebook' })
    );
    f.client.response.mockResolvedValue(new Response('{}', { status: 200 }));
    await expect(runNotebookCommand(options, f.resolve, signal)).rejects.toThrow('already exists');
    expect(f.client.json).toHaveBeenCalledOnce();
  });

  it('creates each missing remote parent before a nested Notebook', async () => {
    const directory = root();
    const f = connection();
    await runNotebookCommand(
      parseNotebookOptions(['create', '--path', 'a/b/c.ipynb', '--project-dir', directory]),
      f.resolve,
      signal
    );
    expect(f.client.json.mock.calls).toEqual([
      ['api/contents/a', 'PUT', { type: 'directory' }],
      ['api/contents/a/b', 'PUT', { type: 'directory' }],
      [
        'api/contents/a/b/c.ipynb',
        'PUT',
        {
          type: 'notebook',
          format: 'json',
          content: { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] },
        },
      ],
    ]);
    expect(f.client.openDocument).toHaveBeenCalledExactlyOnceWith('a/b/c.ipynb');
  });

  it('treats existing remote parents as idempotent and writes only the Notebook', async () => {
    const directory = root();
    const f = connection();
    f.client.response.mockImplementation((route) =>
      Promise.resolve(
        new Response('{}', {
          status: ['api/contents/a?content=0', 'api/contents/a/b?content=0'].includes(route)
            ? 200
            : 404,
        })
      )
    );
    await runNotebookCommand(
      parseNotebookOptions(['create', '--path', 'a/b/c.ipynb', '--project-dir', directory]),
      f.resolve,
      signal
    );
    expect(f.client.json).toHaveBeenCalledExactlyOnceWith(
      'api/contents/a/b/c.ipynb',
      'PUT',
      expect.objectContaining({ type: 'notebook' })
    );
  });

  it('reports the rejected parent path and server reason without creating the Notebook', async () => {
    const directory = root();
    const f = connection();
    f.client.response.mockImplementation((route) =>
      Promise.resolve(
        new Response('{}', { status: route === 'api/contents/a?content=0' ? 200 : 404 })
      )
    );
    f.client.json.mockImplementation((route) =>
      route === 'api/contents/a/b'
        ? Promise.reject(
            new JupyterDiagnosticError({
              layer: 'auth',
              code: 'authentication_rejected',
              phase: 'request',
              status: 403,
              serverBody: '{"reason":"read-only"}',
              message: 'Jupyter API returned HTTP 403',
              hint: 'Verify permissions.',
              outcome: 'rejected',
            })
          )
        : Promise.resolve({})
    );
    await expect(
      runNotebookCommand(
        parseNotebookOptions(['create', '--path', 'a/b/c.ipynb', '--project-dir', directory]),
        f.resolve,
        signal
      )
    ).rejects.toMatchObject({
      diagnostic: {
        layer: 'auth',
        status: 403,
        phase: 'create-parent:a/b',
        message: expect.stringContaining('a/b'),
        serverBody: expect.stringContaining('read-only'),
      },
    });
    expect(f.client.json).toHaveBeenCalledExactlyOnceWith('api/contents/a/b', 'PUT', {
      type: 'directory',
    });
    expect(f.client.openDocument).not.toHaveBeenCalled();
  });

  it('rejects traversal before credentials or remote writes, preserving malformed config', async () => {
    const directory = root();
    const f = connection();
    await expect(
      runNotebookCommand(
        parseNotebookOptions(['create', '--path', '../other.ipynb', '--project-dir', directory]),
        f.resolve,
        signal
      )
    ).rejects.toThrow('relative Notebook path');
    fs.writeFileSync(path.join(directory, '.jupyter', 'config.json'), 'broken');
    await expect(
      runNotebookCommand(
        parseNotebookOptions(['create', '--path', 'research.ipynb', '--project-dir', directory]),
        f.resolve,
        signal
      )
    ).rejects.toThrow('Invalid');
    expect(f.resolve).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(directory, '.jupyter', 'config.json'), 'utf8')).toBe('broken');
  });

  it('keeps concurrent commands out of the Project journal and releases after failure', async () => {
    const directory = root();
    let release!: () => void;
    const held = withNotebookLock(
      directory,
      () =>
        new Promise<void>((done) => {
          release = done;
        })
    );
    expect(fs.readFileSync(path.join(directory, '.jupyter', 'cli.lock', 'pid'), 'utf8')).toBe(
      String(process.pid)
    );
    await expect(withNotebookLock(directory, () => Promise.resolve())).rejects.toMatchObject({
      code: 'EEXIST',
    });
    release();
    await held;
    await expect(
      withNotebookLock(directory, () => Promise.reject(new Error('operation failed')))
    ).rejects.toThrow('operation failed');
    expect(fs.existsSync(path.join(directory, '.jupyter', 'cli.lock'))).toBe(false);
  });

  it('rejects a symlinked Project state directory before writing outside the Project', async () => {
    const directory = root();
    const outside = root();
    fs.symlinkSync(outside, path.join(directory, '.jupyter'));
    await expect(withNotebookLock(directory, () => Promise.resolve())).rejects.toThrow('Unsafe');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('queries cached original results in a new CLI invocation without network or RTC', async () => {
    const directory = root();
    const reference = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    new JupyterProjectConfigStore(directory).linkNotebook(reference);
    const journal = new DatalayerRunStore(directory);
    journal.reserve('original', {
      ...reference,
      cellId: 'cell',
      sourceHash: 'a'.repeat(64),
      kernelId: 'original-kernel',
    });
    journal.update('original', {
      state: 'completed',
      observation: {
        state: 'completed',
        result: { outputs: [{ output_type: 'stream', text: 'cached result' }] },
      },
    });
    const resolved = vi.fn((): Promise<NotebookCLIConnection> => {
      throw new Error('offline');
    });
    const options = parseNotebookOptions([
      'status',
      '--project-dir',
      directory,
      '--input-file',
      '-',
    ]);
    expect(
      await runNotebookCommand(options, resolved, signal, () =>
        JSON.stringify({ notebookId: notebookIdentifier(reference), runId: 'original' })
      )
    ).toMatchObject({
      state: 'completed',
      kernelId: 'original-kernel',
      result: { outputs: [{ text: 'cached result' }] },
    });
    expect(resolved).not.toHaveBeenCalled();
  });

  it('emits one JSON result in the real public CLI with no SDK/config initialization', async () => {
    const directory = root();
    const env = { ...process.env, JUPYTERLAB_HOST: '', JUPYTERLAB_PASS: '', JUPYTERLAB_TOKEN: '' };
    for (const command of ['tools', 'list']) {
      const result = await execute(
        process.execPath,
        [
          path.join(repository, 'bin/disclaude.js'),
          'jupyter',
          command,
          '--project-dir',
          directory,
          '--no-interactive',
        ],
        { cwd: directory, env, timeout: 15000 }
      );
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command });
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
      expect(result.stderr).not.toContain('Configuration file loaded');
    }
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});

describe('Jupyter CLI wait options (#5320)', () => {
  it('parses --wait/--timeout for execute and status and rejects other uses', () => {
    const waitExecute = parseNotebookOptions(['execute', '--wait', '--timeout', '30']);
    expect(waitExecute.wait).toBe(true);
    expect(waitExecute.timeoutSeconds).toBe(30);
    expect(parseNotebookOptions(['execute', '--wait']).timeoutSeconds).toBeUndefined();
    expect(parseNotebookOptions(['status', '--wait', '--timeout', '0.5']).timeoutSeconds).toBe(0.5);
    expect(() => parseNotebookOptions(['read-cell', '--wait'])).toThrow(
      /only valid for execute and status/
    );
    expect(() => parseNotebookOptions(['execute', '--timeout', '30'])).toThrow(
      /--timeout requires --wait/
    );
    expect(() => parseNotebookOptions(['execute', '--wait', '--timeout', 'abc'])).toThrow(
      /Invalid --timeout seconds/
    );
    expect(() => parseNotebookOptions(['execute', '--wait', '--timeout', '--verbose'])).toThrow(
      /requires a positive seconds value/
    );
    expect(() => parseNotebookOptions(['execute', '--wait', '--wait'])).toThrow(/Repeated/);
    expect(() => parseNotebookOptions(['execute', '--wait', '--timeout', '0'])).toThrow(
      /Invalid --timeout seconds/
    );
  });

  it('status --wait holds the Project lock only per poll, never across the wait', async () => {
    const directory = root();
    const f = connection();
    const reference = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    new JupyterProjectConfigStore(directory).linkNotebook(reference);
    const journal = new DatalayerRunStore(directory);
    journal.reserve('original', {
      ...reference,
      cellId: 'cell',
      sourceHash: 'a'.repeat(64),
      kernelId: 'kernel-1',
    });
    journal.update('original', {
      state: 'running',
      handle: { requestId: 'request-original' } as never,
      observation: { state: 'running', httpStatus: 202, result: { outputs: [] } },
    });
    const gates: Array<(value: unknown) => void> = [];
    let observations = 0;
    const client = {
      ...f.client,
      observe: vi.fn(
        () =>
          new Promise((settled) => {
            observations += 1;
            gates.push(settled);
          })
      ),
    };
    const resolve = vi.fn((): Promise<NotebookCLIConnection> =>
      Promise.resolve({
        client: client as unknown as DatalayerJupyterClient,
        connectionId: 'configured',
        namespace: 'endpoint-fingerprint',
      })
    );
    const options = parseNotebookOptions([
      'status',
      '--project-dir',
      directory,
      '--input-file',
      '-',
      '--wait',
      '--timeout',
      '12',
    ]);
    const waiting = runNotebookCommand(options, resolve, signal, () =>
      JSON.stringify({ notebookId: notebookIdentifier(reference), runId: 'original' })
    );
    const running = { state: 'running', httpStatus: 202, result: { outputs: [] } };
    // The initial status query runs under runNotebookCommand's lock.
    await vi.waitFor(() => expect(observations).toBe(1));
    await expect(withNotebookLock(directory, () => Promise.resolve())).rejects.toMatchObject({
      code: 'EEXIST',
    });
    gates[0](running);
    // Each wait poll re-acquires the lock for its own journal-writing query.
    await vi.waitFor(() => expect(observations).toBe(2), { timeout: 4000 });
    await expect(withNotebookLock(directory, () => Promise.resolve())).rejects.toMatchObject({
      code: 'EEXIST',
    });
    gates[1]({
      state: 'running',
      httpStatus: 202,
      result: { outputs: [{ output_type: 'stream', name: 'stdout', text: 'mid-run' }] },
    });
    // Between polls the lock is free: progress queries keep working mid-wait.
    await vi.waitFor(() =>
      expect(withNotebookLock(directory, () => Promise.resolve('free'))).resolves.toBe('free')
    );
    await vi.waitFor(() => expect(observations).toBe(3), { timeout: 4000 });
    gates[2]({
      state: 'completed',
      httpStatus: 200,
      result: { execution_count: 1, outputs: [] },
    });
    const result = (await waiting) as { state: string; wait: { state: string } };
    expect(result.state).toBe('completed');
    expect(result.wait.state).toBe('completed');
    expect(fs.existsSync(path.join(directory, '.jupyter', 'cli.lock'))).toBe(false);
  }, 15000);
});

describe('Jupyter wait-execution command (#5750)', () => {
  it('tracks a run per poll, prints progress on stderr and returns the terminal status', async () => {
    const directory = root();
    const f = connection();
    const reference = {
      connectionId: 'configured',
      serverNamespace: 'endpoint-fingerprint',
      documentId: 'document-1',
      contentPath: 'research.ipynb',
    };
    new JupyterProjectConfigStore(directory).linkNotebook(reference);
    const journal = new DatalayerRunStore(directory);
    journal.reserve('original', { ...reference, cellId: 'cell', sourceHash: 'a'.repeat(64), kernelId: 'kernel-1' });
    journal.update('original', {
      state: 'running',
      handle: { requestId: 'request-original' } as never,
      observation: { state: 'running', httpStatus: 202, result: { outputs: [] } },
    });
    const observations = [
      { state: 'running', httpStatus: 202, result: { outputs: [{ output_type: 'stream', name: 'stdout', text: 'mid-run' }] } },
      { state: 'completed', httpStatus: 200, result: { execution_count: 1, outputs: [{ output_type: 'stream', name: 'stdout', text: 'mid-run' }] } },
    ];
    const client = { ...f.client, observe: vi.fn(() => Promise.resolve(observations.shift())) };
    const resolve = vi.fn((): Promise<NotebookCLIConnection> =>
      Promise.resolve({ client: client as unknown as DatalayerJupyterClient, connectionId: 'configured', namespace: 'endpoint-fingerprint' })
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = (await runNotebookCommand(
        parseNotebookOptions(['wait-execution', '--project-dir', directory, '--input-file', '-', '--poll-interval', '1', '--timeout', '30']),
        resolve,
        signal,
        () => JSON.stringify({ notebookId: notebookIdentifier(reference), runId: 'original' })
      )) as { state: string; wait: { state: string }; polls: number; result: { executionCount: number }; progress: Array<{ poll: number; state: string; stdoutBytes: number; executionCount?: number }> };
      expect(result.state).toBe('completed');
      expect(result.wait.state).toBe('completed');
      expect(result.result.executionCount).toBe(1);
      expect(result.progress[1].executionCount).toBe(1);
      expect(result.polls).toBe(2);
      expect(result.progress.map((sample) => [sample.poll, sample.state, sample.stdoutBytes])).toEqual([[1, 'running', 7], [2, 'completed', 0]]);
      const lines = stderr.mock.calls.map((call) => JSON.parse(String(call[0]))).filter((line) => line.jupyterProgress);
      expect(lines.map((line) => line.jupyterProgress.state)).toEqual(['running', 'completed']);
      // The stdout cursor of the first poll is passed back to the second one.
      expect(client.observe).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(path.join(directory, '.jupyter', 'cli.lock'))).toBe(false);
      expect(f.resolve).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  }, 15000);

  it('rejects the input before any connection when the original ids are missing', async () => {
    const f = connection();
    await expect(runNotebookCommand(
      parseNotebookOptions(['wait-execution', '--project-dir', root(), '--input-file', '-']),
      f.resolve, signal, () => JSON.stringify({ notebookId: 'owned' })
    )).rejects.toThrow('wait-execution input');
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.client.openDocument).not.toHaveBeenCalled();
  });

  it('scopes --poll-interval and --timeout to wait-execution', () => {
    const scoped = parseNotebookOptions(['wait-execution', '--input-file', '-', '--timeout', '30', '--poll-interval', '2']);
    expect(scoped).toMatchObject({ command: 'wait-execution', timeoutSeconds: 30, pollIntervalSeconds: 2 });
    expect(scoped.wait).toBeUndefined();
    expect(() => parseNotebookOptions(['status', '--input-file', '-', '--poll-interval', '2'])).toThrow(/only valid for wait-execution/);
    expect(() => parseNotebookOptions(['wait-execution', '--poll-interval', '0'])).toThrow(/from 1 up to 3600/);
    expect(() => parseNotebookOptions(['wait-execution', '--poll-interval', '1', '--poll-interval', '1'])).toThrow(/Repeated/);
    expect(() => parseNotebookOptions(['wait-execution', '--wait'])).toThrow(/only valid for execute and status/);
  });
});
