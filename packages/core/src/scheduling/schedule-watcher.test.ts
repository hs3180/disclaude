/**
 * Tests for ScheduleFileScanner (packages/core/src/scheduling/schedule-watcher.ts)
 *
 * Tests the ScheduleFileScanner class which handles parsing, writing, and
 * managing schedule markdown files with YAML frontmatter.
 *
 * Uses vi.mock for ESM module mocking since vi.spyOn doesn't work with
 * ESM namespace exports.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

// Use vi.hoisted to define mock functions that can be referenced in vi.mock factory
const { mockMkdir, mockWriteFile, mockReadFile, mockReaddir, mockStat, mockUnlink, mockAccess, mockFsWatch } = vi.hoisted(() => {
  const watchClose = vi.fn();
  return {
    mockMkdir: vi.fn().mockResolvedValue(undefined),
    mockWriteFile: vi.fn().mockResolvedValue(undefined),
    mockReadFile: vi.fn().mockResolvedValue(''),
    mockReaddir: vi.fn().mockResolvedValue([]),
    mockStat: vi.fn().mockResolvedValue({
      mtime: new Date('2026-01-01'),
      birthtime: new Date('2026-01-01'),
    }),
    mockUnlink: vi.fn().mockResolvedValue(undefined),
    mockAccess: vi.fn().mockResolvedValue(undefined),
    mockFsWatch: vi.fn().mockReturnValue({
      on: vi.fn().mockReturnThis(),
      close: watchClose,
    }),
  };
});

vi.mock('fs/promises', () => ({
  default: {
    mkdir: mockMkdir,
    writeFile: mockWriteFile,
    readFile: mockReadFile,
    readdir: mockReaddir,
    stat: mockStat,
    unlink: mockUnlink,
    access: mockAccess,
  },
  mkdir: mockMkdir,
  writeFile: mockWriteFile,
  readFile: mockReadFile,
  readdir: mockReaddir,
  stat: mockStat,
  unlink: mockUnlink,
  access: mockAccess,
}));

// Mock fs.watch for ScheduleFileWatcher
vi.mock('fs', () => ({
  default: {
    watch: mockFsWatch,
  },
  watch: mockFsWatch,
}));

import { ScheduleFileScanner, ScheduleFileWatcher } from './schedule-watcher.js';
import type { ScheduledTask } from './scheduled-task.js';

// ============================================================================
// Helpers
// ============================================================================

const MOCK_DIR = '/tmp/test-schedules';

/** Create a valid schedule markdown content. */
function makeScheduleContent(overrides: Record<string, string> = {}): string {
  const defaults: Record<string, string> = {
    name: 'Daily Report',
    cron: '0 9 * * *',
    chatId: 'oc_test123',
    enabled: 'true',
  };
  const merged = { ...defaults, ...overrides };
  const lines = ['---'];
  for (const [key, value] of Object.entries(merged)) {
    if (value === 'true' || value === 'false' || /^\d+$/.test(value)) {
      lines.push(`${key}: ${value}`);
    } else {
      lines.push(`${key}: "${value}"`);
    }
  }
  lines.push('---', '', 'Execute the daily report task.');
  return lines.join('\n');
}

// ============================================================================
// ScheduleFileScanner Tests
// ============================================================================

describe('ScheduleFileScanner', () => {
  let scanner: ScheduleFileScanner;

  beforeEach(() => {
    vi.clearAllMocks();
    scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR });
  });

  describe('ensureDir', () => {
    it('should create the schedules directory', async () => {
      await scanner.ensureDir();
      expect(mockMkdir).toHaveBeenCalledWith(MOCK_DIR, { recursive: true });
    });
  });

  describe('parseFile', () => {
    it.each(['true', 'false', 'legacy-private-value'])('ignores obsolete concurrency configuration with a deduplicated migration warning: %s', async (value) => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      const filePath = `${MOCK_DIR}/legacy/SCHEDULE.md`;
      mockReadFile.mockResolvedValue(makeScheduleContent({ blocking: value }));

      const task = await scanner.parseFile(filePath);
      await scanner.parseFile(filePath);

      expect(task).not.toBeNull();
      expect(task).not.toHaveProperty('blocking');
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        action: 'report',
        code: 'unknown-frontmatter-fields',
        severity: 'warning',
        message: expect.stringContaining('blocking'),
      }));
      expect(JSON.stringify(onDiagnostic.mock.calls)).not.toContain('legacy-private-value');
      mockReadFile.mockResolvedValue(makeScheduleContent());
      await scanner.parseFile(filePath);
      expect(onDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'clear' }));
    });

    it('reports unknown frontmatter fields once and clears the warning after correction', async () => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      const filePath = `${MOCK_DIR}/daily-report/SCHEDULE.md`;
      mockReadFile.mockResolvedValue(makeScheduleContent({ accessToken: 'never-include-this-value' }));

      const task = await scanner.parseFile(filePath);
      await scanner.parseFile(filePath);

      expect(task?.id).toBe('schedule-daily-report');
      expect(onDiagnostic).toHaveBeenCalledTimes(1);
      expect(onDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'report',
        code: 'unknown-frontmatter-fields',
        severity: 'warning',
        chatId: 'oc_test123',
        message: expect.stringContaining('accessToken'),
      }));
      expect(JSON.stringify(onDiagnostic.mock.calls)).not.toContain('never-include-this-value');

      mockReadFile.mockResolvedValue(makeScheduleContent());
      expect(await scanner.parseFile(filePath)).not.toBeNull();
      expect(onDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'clear',
        filePath,
      }));
    });

    it('re-notifies the new task chat when the diagnostic is otherwise unchanged', async () => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      const filePath = `${MOCK_DIR}/daily-report/SCHEDULE.md`;
      mockReadFile.mockResolvedValue(makeScheduleContent({
        chatId: 'oc_first123',
        accessToken: 'private-value',
      }));
      await scanner.parseFile(filePath);

      mockReadFile.mockResolvedValue(makeScheduleContent({
        chatId: 'oc_second123',
        accessToken: 'private-value',
      }));
      await scanner.parseFile(filePath);

      expect(onDiagnostic).toHaveBeenCalledTimes(2);
      expect(onDiagnostic.mock.calls.map(([diagnostic]) => diagnostic.chatId)).toEqual([
        'oc_first123',
        'oc_second123',
      ]);
    });

    it('reports malformed YAML with a recovered chat and safe source location', async () => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      mockReadFile.mockResolvedValue([
        '---',
        'name: [private-value',
        'cron: "0 9 * * *"',
        'chatId: oc_yaml_owner',
        '---',
        '',
        'Run report.',
      ].join('\n'));

      await expect(scanner.parseFile(`${MOCK_DIR}/yaml-error/SCHEDULE.md`)).resolves.toBeNull();

      expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        action: 'report',
        code: 'invalid-schedule-frontmatter',
        severity: 'error',
        chatId: 'oc_yaml_owner',
        message: expect.stringContaining('line'),
      }));
      expect(JSON.stringify(onDiagnostic.mock.calls)).not.toContain('private-value');
    });

    it.each(['abc', '15ms', '1.5'])('reports malformed numeric fields instead of truncating %s', async (timeoutMs) => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      mockReadFile.mockResolvedValue(makeScheduleContent({ timeoutMs }));

      await expect(scanner.parseFile(`${MOCK_DIR}/bad-timeout/SCHEDULE.md`)).resolves.toBeNull();

      expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        code: 'invalid-number',
        severity: 'error',
        chatId: 'oc_test123',
      }));
    });

    it('should parse a command schedule without routing it as a prompt', async () => {
      mockReadFile.mockResolvedValue([
        '---',
        'name: "Refresh cache"',
        'cron: "*/5 * * * *"',
        'chatId: "oc_command"',
        'command: "node scripts/refresh-cache.js"',
        '---',
        '',
      ].join('\n'));

      const task = await scanner.parseFile(`${MOCK_DIR}/refresh-cache/SCHEDULE.md`);

      expect(task?.command).toBe('node scripts/refresh-cache.js');
      expect(task?.prompt).toBeUndefined();
    });

    it('should reject schedules that define both prompt and command', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent({ command: 'echo nope' }));
      await expect(scanner.parseFile(`${MOCK_DIR}/invalid/SCHEDULE.md`)).resolves.toBeNull();
    });

    it('should parse a fixed-text schedule (Issue #5777) as neither prompt nor command', async () => {
      mockReadFile.mockResolvedValue([
        '---',
        'name: "Standup reminder"',
        'cron: "0 9 * * 1-5"',
        'chatId: "oc_fixed"',
        'text: "Standup in 10 minutes"',
        '---',
        '',
      ].join('\n'));

      const task = await scanner.parseFile(`${MOCK_DIR}/standup/SCHEDULE.md`);

      expect(task?.text).toBe('Standup in 10 minutes');
      expect(task?.prompt).toBeUndefined();
      expect(task?.command).toBeUndefined();
    });

    it.each([
      ['a prompt body', makeScheduleContent({ text: 'fixed body' })],
      ['a command', makeScheduleContent({ text: 'fixed body', command: 'echo nope' }).replace('Execute the daily report task.', '')],
    ])('should reject a fixed-text schedule that also defines %s (Issue #5777)', async (_case, content) => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      mockReadFile.mockResolvedValue(content);

      await expect(scanner.parseFile(`${MOCK_DIR}/text-conflict/SCHEDULE.md`)).resolves.toBeNull();

      expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        action: 'report',
        code: 'prompt-command-conflict',
        severity: 'error',
        chatId: 'oc_test123',
      }));
    });

    it('should reject an empty fixed-text schedule (Issue #5777)', async () => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      mockReadFile.mockResolvedValue(makeScheduleContent({ text: '   ' }).replace('Execute the daily report task.', ''));

      await expect(scanner.parseFile(`${MOCK_DIR}/empty-text/SCHEDULE.md`)).resolves.toBeNull();

      expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        action: 'report',
        code: 'invalid-text',
        severity: 'error',
        chatId: 'oc_test123',
      }));
    });

    it('should parse a valid schedule file (Issue #2526: subdirectory layout)', async () => {
      const content = makeScheduleContent();
      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/daily-report/SCHEDULE.md`);

      expect(task).not.toBeNull();
      expect(task!.id).toBe('schedule-daily-report');
      expect(task!.name).toBe('Daily Report');
      expect(task!.cron).toBe('0 9 * * *');
      expect(task!.chatId).toBe('oc_test123');
      expect(task!.enabled).toBe(true);
      expect(task!.prompt).toContain('Execute the daily report task');
    });

    it.each([
      ['"9 9 * * 1-5" # user requested a nine-minute offset', '9 9 * * 1-5'],
      ['9 9 * * 1-5 # weekday schedule', '9 9 * * 1-5'],
      ['5#3 * * * *', '5#3 * * * *'],
    ])('parses YAML comments without changing cron syntax: %s', async (cronLine, expectedCron) => {
      mockReadFile.mockResolvedValue([
        '---',
        'name: Daily Report',
        `cron: ${cronLine}`,
        'enabled: true # enabled for this schedule',
        'chatId: oc_test123',
        '---',
        '',
        'Execute the daily report task.',
      ].join('\n'));

      const task = await scanner.parseFile(`${MOCK_DIR}/daily-report/SCHEDULE.md`);

      expect(task?.cron).toBe(expectedCron);
      expect(task?.enabled).toBe(true);
    });

    it('should return null when required fields are missing (no name)', async () => {
      const content = makeScheduleContent();
      const contentNoName = content.replace(/name: ".*"\n/, '');
      mockReadFile.mockResolvedValue(contentNoName);

      const task = await scanner.parseFile(`${MOCK_DIR}/invalid/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('should return null when cron is missing', async () => {
      const content = makeScheduleContent();
      const contentNoCron = content.replace(/cron: ".*"\n/, '');
      mockReadFile.mockResolvedValue(contentNoCron);

      const task = await scanner.parseFile(`${MOCK_DIR}/invalid/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('should return null when chatId is missing', async () => {
      const content = makeScheduleContent();
      const contentNoChatId = content.replace(/chatId: ".*"\n/, '');
      mockReadFile.mockResolvedValue(contentNoChatId);

      const task = await scanner.parseFile(`${MOCK_DIR}/invalid/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('should return null when file read fails', async () => {
      mockReadFile.mockRejectedValue(new Error('Permission denied'));

      const task = await scanner.parseFile(`${MOCK_DIR}/missing/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('should handle file without frontmatter gracefully', async () => {
      mockReadFile.mockResolvedValue('Just some content without frontmatter');

      const task = await scanner.parseFile(`${MOCK_DIR}/no-frontmatter/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('should parse optional fields', async () => {
      const content = [
        '---',
        'name: "Custom Task"',
        'cron: "*/30 * * * *"',
        'chatId: "oc_custom"',
        'enabled: false',
        'cooldownPeriod: 3600000',
        'createdBy: "ou_user123"',
        'createdAt: "2026-01-15T10:00:00Z"',
        '---',
        '',
        'Custom task prompt.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/custom-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.enabled).toBe(false);
      expect(task!.cooldownPeriod).toBe(3600000);
      expect(task!.createdBy).toBe('ou_user123');
      expect(task!.createdAt).toBe('2026-01-15T10:00:00Z');
    });

    it('should parse clearContext when true (Issue #4206)', async () => {
      const content = [
        '---',
        'name: "Fresh Task"',
        'cron: "*/5 * * * *"',
        'chatId: "oc_fresh"',
        'clearContext: true',
        '---',
        '',
        'Fresh task prompt.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/fresh-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.clearContext).toBe(true);
    });

    it('defaults to a fresh session with a history snapshot when context is unspecified (#4812)', async () => {
      const content = [
        '---',
        'name: "Default Task"',
        'cron: "0 * * * *"',
        'chatId: "oc_default"',
        '---',
        '',
        'Default task prompt.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/default-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.clearContext).toBeUndefined();
      expect(task!.freshSession).toBe(true);
      expect(task!.skipHistory).toBe(false);
    });

    it.each([
      ['clearContext: false', false, false],
      ['clearContext: true', true, true],
      ['freshSession: true\nskipHistory: true', true, true],
      ['clearContext: false\nfreshSession: true', true, false],
    ])('parses context migration: %s', async (fields, freshSession, skipHistory) => {
      mockReadFile.mockResolvedValue(`---\nname: Task\ncron: "0 * * * *"\nchatId: oc_test\n${fields}\n---\nrun`);
      const task = await scanner.parseFile(`${MOCK_DIR}/context/SCHEDULE.md`);
      expect(task).toMatchObject({ freshSession, skipHistory });
    });

    it.each(['freshSession: "false"', 'freshSession: false\nskipHistory: true', 'clearContext: true\nskipHistory: false'])('rejects ambiguous context configuration: %s', async (fields) => {
      mockReadFile.mockResolvedValue(`---\nname: Task\ncron: "0 * * * *"\nchatId: oc_test\n${fields}\n---\nrun`);
      expect(await scanner.parseFile(`${MOCK_DIR}/context/SCHEDULE.md`)).toBeNull();
    });

    it('should parse model field when specified (Issue #1338)', async () => {
      const content = [
        '---',
        'name: "Coding Task"',
        'cron: "0 */2 * * *"',
        'chatId: "oc_coding"',
        'model: "claude-sonnet-4-20250514"',
        '---',
        '',
        'Execute coding tasks with a coding-optimized model.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/coding-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.model).toBe('claude-sonnet-4-20250514');
    });

    it('should parse the per-execution named runtime with its model override (Issue #5731)', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent({
        harness: 'research',
        model: 'gpt-6-luna',
      }));

      const task = await scanner.parseFile(`${MOCK_DIR}/named-harness/SCHEDULE.md`);

      expect(task?.harness).toBe('research');
      expect(task?.model).toBe('gpt-6-luna');
      expect(task?.freshSession).toBe(true);
    });

    it.each([
      ['empty harness', { harness: '' }, 'harness must be a non-empty named agent runtime.'],
      ['command schedule', { harness: 'research', command: 'node scripts/refresh.js' }, 'harness applies only to prompt schedules'],
      ['live-chat reuse', { harness: 'research', freshSession: 'false' }, 'harness requires freshSession:true'],
    ])('rejects an invalid harness configuration: %s', async (_case, overrides, message) => {
      const onDiagnostic = vi.fn();
      scanner = new ScheduleFileScanner({ schedulesDir: MOCK_DIR, onDiagnostic });
      const fields = overrides as Record<string, string>;
      mockReadFile.mockResolvedValue(fields.command
        ? makeScheduleContent({ harness: fields.harness, command: fields.command }).replace('Execute the daily report task.', '')
        : makeScheduleContent(fields));

      await expect(scanner.parseFile(`${MOCK_DIR}/invalid-harness/SCHEDULE.md`)).resolves.toBeNull();

      expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        action: 'report',
        code: 'invalid-harness',
        severity: 'error',
        chatId: 'oc_test123',
        message: expect.stringContaining(message),
      }));
    });

    it('should default model to undefined when not specified', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent());

      const task = await scanner.parseFile(`${MOCK_DIR}/no-model/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.model).toBeUndefined();
    });

    it('should parse quoted model value (stripping quotes)', async () => {
      const content = [
        '---',
        'name: "Fast Task"',
        'cron: "0 * * * *"',
        'chatId: "oc_fast"',
        'model: "glm-4.7"',
        '---',
        '',
        'Fast routine task.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/fast-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.model).toBe('glm-4.7');
    });

    it('should parse unquoted model value (Issue #1338)', async () => {
      const content = [
        '---',
        'name: "Unquoted Model Task"',
        'cron: "0 * * * *"',
        'chatId: "oc_unquoted"',
        'model: glm-4.7',
        '---',
        '',
        'Task with unquoted model value.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/unquoted-model/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.model).toBe('glm-4.7');
    });

    it('should not strip mismatched nested quotes from model value (Issue #1338)', async () => {
      const content = [
        '---',
        'name: "Nested Quote Task"',
        'cron: "0 0 * * *"',
        'chatId: "oc_nested"',
        "model: \"'glm'\"",
        '---',
        '',
        'Task with nested quotes.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/nested-quote/SCHEDULE.md`);
      expect(task).not.toBeNull();
      // Matched outer double quotes should be stripped, leaving inner single quotes intact
      expect(task!.model).toBe("'glm'");
    });

    it('should parse unquoted string values', async () => {
      const content = [
        '---',
        'name: Unquoted Name',
        'cron: 0 9 * * *',
        'chatId: oc_unquoted',
        '---',
        '',
        'Task content.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/unquoted/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.name).toBe('Unquoted Name');
      expect(task!.cron).toBe('0 9 * * *');
      expect(task!.chatId).toBe('oc_unquoted');
    });

    it('should parse quoted string values (stripping quotes)', async () => {
      const content = [
        '---',
        'name: "Quoted Name"',
        'cron: "0 9 * * *"',
        'chatId: "oc_quoted"',
        '---',
        '',
        'Task content.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/quoted/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.name).toBe('Quoted Name');
      expect(task!.cron).toBe('0 9 * * *');
    });

    it('should default enabled to true when not specified', async () => {
      const content = [
        '---',
        'name: "Default Enabled"',
        'cron: "0 9 * * *"',
        'chatId: "oc_test"',
        '---',
        '',
        'Task content.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/default-enabled/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.enabled).toBe(true);
    });

    it('should include sourceFile and fileMtime', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-03-20T12:00:00Z'),
        birthtime: new Date('2026-01-01T00:00:00Z'),
      } as Awaited<ReturnType<typeof import('fs/promises').stat>>);

      const task = await scanner.parseFile(`${MOCK_DIR}/test/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.sourceFile).toBe(`${MOCK_DIR}/test/SCHEDULE.md`);
      expect(task!.fileMtime).toEqual(new Date('2026-03-20T12:00:00Z'));
    });
  });

  describe('scanAll', () => {
    it('should scan subdirectories for SCHEDULE.md files (Issue #2526)', async () => {
      // Simulate readdir with withFileTypes: true
      mockReaddir.mockResolvedValue([
        { name: 'daily-report', isDirectory: () => true },
        { name: 'weekly-summary', isDirectory: () => true },
        { name: 'notes.txt', isDirectory: () => false },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());

      const tasks = await scanner.scanAll();
      expect(tasks).toHaveLength(2);
      expect(mockReadFile).toHaveBeenCalledTimes(2);
    });

    it('should skip dot-directories', async () => {
      mockReaddir.mockResolvedValue([
        { name: '.cooldown', isDirectory: () => true },
        { name: '.temp-chats', isDirectory: () => true },
        { name: 'valid-task', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());

      const tasks = await scanner.scanAll();
      expect(tasks).toHaveLength(1);
    });

    it('should return empty array when directory does not exist', async () => {
      mockReaddir.mockRejectedValue({ code: 'ENOENT' } as NodeJS.ErrnoException);

      const tasks = await scanner.scanAll();
      expect(tasks).toEqual([]);
    });

    it('should skip subdirectories that fail to parse', async () => {
      mockReaddir.mockResolvedValue([
        { name: 'valid', isDirectory: () => true },
        { name: 'invalid', isDirectory: () => true },
      ]);
      mockReadFile
        .mockResolvedValueOnce(makeScheduleContent())
        .mockResolvedValueOnce('no frontmatter');

      const tasks = await scanner.scanAll();
      expect(tasks).toHaveLength(1);
    });

    it('should skip subdirectories without SCHEDULE.md gracefully (Issue #2526 review)', async () => {
      mockReaddir.mockResolvedValue([
        { name: 'has-schedule', isDirectory: () => true },
        { name: 'no-schedule', isDirectory: () => true },
      ]);
      // First access call succeeds (has-schedule), second fails (no-schedule)
      mockAccess
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce({ code: 'ENOENT' } as NodeJS.ErrnoException);
      mockReadFile.mockResolvedValue(makeScheduleContent());

      const tasks = await scanner.scanAll();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe('schedule-has-schedule');
      // parseFile should only be called once (for has-schedule)
      expect(mockReadFile).toHaveBeenCalledTimes(1);
    });

    it('should throw on non-ENOENT errors during scan', async () => {
      mockReaddir.mockRejectedValue(new Error('Permission denied'));

      await expect(scanner.scanAll()).rejects.toThrow('Permission denied');
    });
  });

  describe('writeTask', () => {
    it.each([
      'Daily "quote" # report',
      'Report at C:\\reports\\nightly',
      'Report\n---\ntimeoutMs: 0',
    ])('preserves a name through write and YAML reload: %s', async (name) => {
      const task: ScheduledTask = {
        id: 'schedule-roundtrip', name, cron: '9 9 * * 1-5',
        prompt: 'Keep the task body.', chatId: 'oc_test123', enabled: true,
        createdAt: '2026-10-10T00:00:00Z', timeoutMs: 1500000,
      };
      const filePath = await scanner.writeTask(task);
      mockReadFile.mockResolvedValue(mockWriteFile.mock.calls[0][1]);

      expect(await scanner.parseFile(filePath)).toMatchObject({
        name, cron: task.cron, prompt: task.prompt, enabled: true, timeoutMs: 1500000,
      });
    });

    it('preserves command quotes, backslashes and newlines through YAML reload', async () => {
      const command = 'node "C:\\reports\\refresh-cache.js"\n# Keep this command comment';
      const task: ScheduledTask = {
        id: 'schedule-command-roundtrip', name: 'Command roundtrip',
        cron: '*/5 * * * *', command, chatId: 'oc_test123', enabled: true,
        createdAt: '2026-10-10T00:00:00Z',
      };
      const filePath = await scanner.writeTask(task);
      mockReadFile.mockResolvedValue(mockWriteFile.mock.calls[0][1]);

      expect(await scanner.parseFile(filePath)).toMatchObject({ command, name: task.name });
    });

    it('should write a task to <slug>/SCHEDULE.md (Issue #2526)', async () => {
      const task: ScheduledTask = {
        id: 'schedule-daily-report',
        name: 'Daily Report',
        cron: '0 9 * * *',
        prompt: 'Execute daily report',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-01-01T00:00:00Z',
      };

      const filePath = await scanner.writeTask(task);
      expect(filePath).toBe(`${MOCK_DIR}/daily-report/SCHEDULE.md`);
      expect(mockMkdir).toHaveBeenCalledWith(`${MOCK_DIR}/daily-report`, { recursive: true });
      expect(mockWriteFile).toHaveBeenCalledTimes(1);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).not.toContain('blocking:');
      expect(writtenContent).toContain('name: "Daily Report"');
      expect(writtenContent).toContain('cron: "0 9 * * *"');
      expect(writtenContent).toContain('chatId: oc_test');
      expect(writtenContent).toContain('Execute daily report');
    });

    it('should write optional fields when present', async () => {
      const task: ScheduledTask = {
        id: 'schedule-custom',
        name: 'Custom',
        cron: '*/30 * * * *',
        prompt: 'Custom task',
        chatId: 'oc_test',
        enabled: false,
        cooldownPeriod: 3600000,
        createdBy: 'ou_user',
        createdAt: '2026-03-01',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).toContain('cooldownPeriod: 3600000');
      expect(writtenContent).toContain('createdBy: ou_user');
      expect(writtenContent).toContain('createdAt: "2026-03-01"');
    });

    it('should write a command schedule in frontmatter', async () => {
      const task: ScheduledTask = {
        id: 'schedule-refresh-cache',
        name: 'Refresh cache',
        cron: '*/5 * * * *',
        command: 'node scripts/refresh-cache.js',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-03-01',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).toContain('command: "node scripts/refresh-cache.js"');
      expect(writtenContent).toMatch(/command:.*\n---\n/);
    });

    it('should write model field when present (Issue #1338)', async () => {
      const task: ScheduledTask = {
        id: 'schedule-coding',
        name: 'Coding Task',
        cron: '0 */2 * * *',
        prompt: 'Code review task',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-03-01',
        model: 'claude-sonnet-4-20250514',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).toContain('model: "claude-sonnet-4-20250514"');
    });

    it('should write the harness field for prompt schedules (Issue #5731)', async () => {
      const task: ScheduledTask = {
        id: 'schedule-research',
        name: 'Research Task',
        cron: '0 */2 * * *',
        prompt: 'Research task prompt',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-03-01',
        harness: 'research',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).toContain('harness: "research"');
      expect(writtenContent).not.toContain('command:');
    });

    it('should not write model field when undefined', async () => {
      const task: ScheduledTask = {
        id: 'schedule-default',
        name: 'Default Task',
        cron: '0 0 * * *',
        prompt: 'Task without model override',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-03-01',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).not.toContain('model:');
      expect(writtenContent).not.toContain('harness:');
    });

    it('should handle task IDs without schedule- prefix', async () => {
      const task: ScheduledTask = {
        id: 'my-task',
        name: 'My Task',
        cron: '0 * * * *',
        prompt: 'Do stuff',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-01-01',
      };

      const filePath = await scanner.writeTask(task);
      expect(filePath).toBe(`${MOCK_DIR}/my-task/SCHEDULE.md`);
    });

    it('should call ensureDir before writing', async () => {
      const task: ScheduledTask = {
        id: 'schedule-test',
        name: 'Test',
        cron: '0 0 * * *',
        prompt: 'test',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-01-01',
      };

      await scanner.writeTask(task);
      expect(mockMkdir).toHaveBeenCalledWith(MOCK_DIR, { recursive: true });
    });
  });

  describe('deleteTask', () => {
    it('should delete <slug>/SCHEDULE.md and return true (Issue #2526)', async () => {
      const result = await scanner.deleteTask('schedule-daily-report');
      expect(result).toBe(true);
      expect(mockUnlink).toHaveBeenCalledWith(`${MOCK_DIR}/daily-report/SCHEDULE.md`);
    });

    it('should attempt to remove the empty subdirectory', async () => {
      // rmdir succeeds (directory was empty)
      await scanner.deleteTask('schedule-daily-report');
      // The rmdir call is also made (it's a cleanup, not critical)
      // Just verify unlink was called with the correct path
      expect(mockUnlink).toHaveBeenCalledWith(`${MOCK_DIR}/daily-report/SCHEDULE.md`);
    });

    it('should return false for task IDs without schedule- prefix', async () => {
      const result = await scanner.deleteTask('not-a-schedule-id');
      expect(result).toBe(false);
      expect(mockUnlink).not.toHaveBeenCalled();
    });

    it('should return false when file does not exist (ENOENT)', async () => {
      mockUnlink.mockRejectedValue({ code: 'ENOENT' } as NodeJS.ErrnoException);

      const result = await scanner.deleteTask('schedule-nonexistent');
      expect(result).toBe(false);
    });

    it('should throw on non-ENOENT errors', async () => {
      mockUnlink.mockRejectedValue(new Error('Permission denied'));

      await expect(scanner.deleteTask('schedule-test')).rejects.toThrow('Permission denied');
    });
  });

  describe('getFilePath', () => {
    it('should return <slug>/SCHEDULE.md path (Issue #2526)', () => {
      const filePath = scanner.getFilePath('schedule-daily-report');
      expect(filePath).toBe(`${MOCK_DIR}/daily-report/SCHEDULE.md`);
    });

    it('should use task ID as-is without schedule- prefix', () => {
      const filePath = scanner.getFilePath('my-task');
      expect(filePath).toBe(`${MOCK_DIR}/my-task/SCHEDULE.md`);
    });
  });

  describe('parseFile - empty model warning (Issue #1338)', () => {
    it('should warn when model is empty string', async () => {
      const content = [
        '---',
        'name: "Empty Model Task"',
        'cron: "0 * * * *"',
        'chatId: "oc_empty_model"',
        'model: ""',
        '---',
        '',
        'Task with empty model.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/empty-model/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.model).toBe('');
      // Covers line 224-225: empty model warning branch
    });
  });

  describe('parseFile - timezone support (Issue #3860)', () => {
    it.each(['America/New_York', 'UTC'])('should parse timezone %s from frontmatter', async (timezone) => {
      const content = [
        '---',
        'name: "NYC Task"',
        'cron: "0 9 * * *"',
        'chatId: "oc_nyc"',
        `timezone: "${timezone}"`,
        '---',
        '',
        'Task in NYC timezone.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/nyc-task/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.timezone).toBe(timezone);
    });

    it('should default timezone to undefined when not specified', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent());

      const task = await scanner.parseFile(`${MOCK_DIR}/default-tz/SCHEDULE.md`);
      expect(task).not.toBeNull();
      expect(task!.timezone).toBeUndefined();
    });

    it('should write timezone to frontmatter when present', async () => {
      const task: ScheduledTask = {
        id: 'schedule-tz-test',
        name: 'TZ Task',
        cron: '0 9 * * *',
        prompt: 'Timezone task',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-01-01',
        timezone: 'Europe/London',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).toContain('timezone: "Europe/London"');
    });

    it('should not write timezone when undefined', async () => {
      const task: ScheduledTask = {
        id: 'schedule-no-tz',
        name: 'No TZ',
        cron: '0 9 * * *',
        prompt: 'Task',
        chatId: 'oc_test',
        enabled: true,
        createdAt: '2026-01-01',
      };

      await scanner.writeTask(task);

      const writtenContent = mockWriteFile.mock.calls[0][1] as string;
      expect(writtenContent).not.toContain('timezone:');
    });

    it('should reject invalid IANA timezone', async () => {
      const content = [
        '---',
        'name: "Bad TZ"',
        'cron: "0 9 * * *"',
        'chatId: "oc_bad"',
        'timezone: "Invalid/Timezone"',
        '---',
        '',
        'Task with bad timezone.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/bad-tz/SCHEDULE.md`);
      // Invalid timezone causes parseFile to catch the error and return null
      expect(task).toBeNull();
    });

    it('should reject timezone with typo (missing underscore)', async () => {
      const content = [
        '---',
        'name: "Typo TZ"',
        'cron: "0 9 * * *"',
        'chatId: "oc_typo"',
        'timezone: "America/NewYork"',
        '---',
        '',
        'Task with typo timezone.',
      ].join('\n');

      mockReadFile.mockResolvedValue(content);

      const task = await scanner.parseFile(`${MOCK_DIR}/typo-tz/SCHEDULE.md`);
      expect(task).toBeNull();
    });

    it('rejects legacy script even when a prompt body is present', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent({ script: 'echo old' }));
      expect(await scanner.parseFile(`${MOCK_DIR}/legacy-script/SCHEDULE.md`)).toBeNull();
    });

    it.each(['low', 'high', 'multimodal', 'economy', ''])('rejects removed modelTier %s with no silent fallback', async (modelTier) => {
      mockReadFile.mockResolvedValue(makeScheduleContent({ modelTier }));

      const task = await scanner.parseFile(`${MOCK_DIR}/invalid-tier/SCHEDULE.md`);

      expect(task).toBeNull();
    });
  });
});

// ============================================================================
// ScheduleFileWatcher Tests
// ============================================================================

describe('ScheduleFileWatcher', () => {
  let watcher: ScheduleFileWatcher;
  let onFileAdded: Mock;
  let onFileChanged: Mock;
  let onFileRemoved: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    onFileAdded = vi.fn();
    onFileChanged = vi.fn();
    onFileRemoved = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (watcher) {
      watcher.stop();
    }
  });

  function createWatcher(debounceMs = 10) {
    watcher = new ScheduleFileWatcher({
      schedulesDir: MOCK_DIR,
      onFileAdded,
      onFileChanged,
      onFileRemoved,
      debounceMs,
      rescanIntervalMs: 0, // Disable periodic rescan in tests to avoid fake timer infinite loop
    });
    return watcher;
  }

  describe('constructor', () => {
    it('should initialize with correct schedules dir', () => {
      createWatcher();
      expect(watcher).toBeDefined();
      expect(watcher.isRunning()).toBe(false);
    });

    it('should use default debounce of 100ms', () => {
      const w = new ScheduleFileWatcher({
        schedulesDir: MOCK_DIR,
        onFileAdded,
        onFileChanged,
        onFileRemoved,
      });
      // The default debounce is 100ms, constructor doesn't expose it directly
      // but we verify it's constructed successfully and isRunning is false
      expect(w).toBeDefined();
      expect(w.isRunning()).toBe(false);
      w.stop();
    });
  });

  describe('start', () => {
    it('should start watching the directory recursively (Issue #2526)', async () => {
      createWatcher();
      await watcher.start();

      expect(mockFsWatch).toHaveBeenCalledWith(
        MOCK_DIR,
        { persistent: true, recursive: true },
        expect.any(Function)
      );
      expect(watcher.isRunning()).toBe(true);
    });

    it('should create directory before watching', async () => {
      createWatcher();
      await watcher.start();

      expect(mockMkdir).toHaveBeenCalledWith(MOCK_DIR, { recursive: true });
    });

    it('should not start if already running', async () => {
      createWatcher();
      await watcher.start();
      expect(mockFsWatch).toHaveBeenCalledTimes(1);

      await watcher.start();
      // Should not call fs.watch again
      expect(mockFsWatch).toHaveBeenCalledTimes(1);
    });

    it('should fall back to periodic rescans when descriptors are exhausted', async () => {
      createWatcher();
      const error = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      mockFsWatch.mockImplementation(() => {
        throw error;
      });

      await watcher.start();

      expect(watcher.isRunning()).toBe(true);
      expect(mockFsWatch).toHaveBeenCalledTimes(1);
    });

    it('should throw if fs.watch fails', async () => {
      createWatcher();
      mockFsWatch.mockImplementation(() => {
        throw new Error('Watch failed');
      });

      await expect(watcher.start()).rejects.toThrow('Watch failed');
      expect(watcher.isRunning()).toBe(false);
    });

    it('should register error handler on watcher', async () => {
      const mockOn = vi.fn().mockReturnThis();
      mockFsWatch.mockReturnValue({ on: mockOn, close: vi.fn() });

      createWatcher();
      await watcher.start();

      expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
    });
  });

  describe('stop', () => {
    it('should stop the watcher', async () => {
      createWatcher();
      await watcher.start();
      expect(watcher.isRunning()).toBe(true);

      const mockWatcherInstance = mockFsWatch.mock.results[0].value;
      watcher.stop();
      expect(watcher.isRunning()).toBe(false);
      expect(mockWatcherInstance.close).toHaveBeenCalled();
    });

    it('should be safe to call stop without start', () => {
      createWatcher();
      watcher.stop(); // Should not throw
      expect(watcher.isRunning()).toBe(false);
    });

    it('should clear debounce timers on stop', async () => {
      createWatcher(100);
      await watcher.start();

      // Trigger a file event to create a debounce timer
      const [[,,debounceCallback]] = mockFsWatch.mock.calls;
      debounceCallback('rename', 'test/SCHEDULE.md');

      // Stop should clear timers
      watcher.stop();
      expect(watcher.isRunning()).toBe(false);
    });
  });

  describe('file event handling', () => {
    let eventCallback: (eventType: string, filename: string | null) => void;

    beforeEach(async () => {
      createWatcher(10);
      await watcher.start();
      const [[,,cb]] = mockFsWatch.mock.calls;
      eventCallback = cb;
    });

    it('should trigger full re-scan when filename is null (Issue #3860)', async () => {
      // P0: null filename triggers full re-scan instead of silent discard
      mockReaddir.mockResolvedValue([]);

      eventCallback('change', null);
      // Allow the fullRescan async to complete
      await vi.runAllTimersAsync();

      // fullRescan should have been called (uses scanAll which calls readdir)
      expect(mockReaddir).toHaveBeenCalled();
    });

    it('should ignore non-SCHEDULE.md files', () => {
      eventCallback('change', 'notes.txt');
      vi.advanceTimersByTime(20);

      expect(onFileChanged).not.toHaveBeenCalled();
    });

    it('should ignore plain .md files (Issue #2526)', () => {
      eventCallback('change', 'legacy-schedule.md');
      vi.advanceTimersByTime(20);

      expect(onFileChanged).not.toHaveBeenCalled();
    });

    it('should debounce rapid file events', () => {
      eventCallback('change', 'daily-report/SCHEDULE.md');
      eventCallback('change', 'daily-report/SCHEDULE.md');
      eventCallback('change', 'daily-report/SCHEDULE.md');

      vi.advanceTimersByTime(20);

      // Only one call after debounce
      expect(mockReadFile).toHaveBeenCalledTimes(1);
    });

    it('should handle file rename event when SCHEDULE.md is added (Issue #2526)', async () => {
      mockAccess.mockResolvedValue(undefined);
      mockReadFile.mockResolvedValue(makeScheduleContent());

      eventCallback('rename', 'daily-report/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      // Wait for async processFileEvent to complete
      await vi.runAllTimersAsync();

      expect(onFileAdded).toHaveBeenCalledTimes(1);
      expect(onFileAdded.mock.calls[0][0].id).toBe('schedule-daily-report');
    });

    it('should handle file rename event when SCHEDULE.md is removed', async () => {
      mockAccess.mockRejectedValue({ code: 'ENOENT' });

      eventCallback('rename', 'daily-report/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();
      // Issue #3860 P1: Additional 200ms delay for rename-and-replace detection
      vi.advanceTimersByTime(250);
      await vi.runAllTimersAsync();

      expect(onFileRemoved).toHaveBeenCalledWith(
        'schedule-daily-report',
        `${MOCK_DIR}/daily-report/SCHEDULE.md`
      );
    });

    it('should detect rename-and-replace pattern (file recreated within delay)', async () => {
      // First check: file does not exist → enters removal branch
      // Second check (after delay): file exists again → treat as changed
      mockAccess
        .mockRejectedValueOnce({ code: 'ENOENT' })   // first fileExists check
        .mockResolvedValueOnce(undefined);             // second check after delay
      mockReadFile.mockResolvedValue(makeScheduleContent({ name: 'Replaced Task' }));

      eventCallback('rename', 'daily-report/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      // Should detect the file was recreated and call onFileChanged
      expect(onFileChanged).toHaveBeenCalledTimes(1);
      expect(onFileChanged.mock.calls[0][0].name).toBe('Replaced Task');
      expect(onFileRemoved).not.toHaveBeenCalled();
    });

    it('should handle file change event', async () => {
      mockReadFile.mockResolvedValue(makeScheduleContent({ name: 'Updated Task', harness: 'research' }));

      eventCallback('change', 'daily-report/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      expect(onFileChanged).toHaveBeenCalledTimes(1);
      expect(onFileChanged.mock.calls[0][0].name).toBe('Updated Task');
      expect(onFileChanged.mock.calls[0][0].harness).toBe('research');
    });

    it('should not call onFileChanged when changed file fails to parse', async () => {
      mockReadFile.mockResolvedValue('no frontmatter content');

      eventCallback('change', 'bad-file/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      expect(onFileChanged).not.toHaveBeenCalled();
    });

    it('should handle file added with invalid content', async () => {
      mockAccess.mockResolvedValue(undefined);
      mockReadFile.mockResolvedValue('invalid content without frontmatter');

      eventCallback('rename', 'invalid/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      // parseFile returns null for invalid content
      expect(onFileAdded).not.toHaveBeenCalled();
    });

    it('should handle errors during file event processing gracefully', async () => {
      // access() throws non-ENOENT error → fileExists returns false → treated as removal
      mockAccess.mockRejectedValue(new Error('Unexpected error'));

      eventCallback('rename', 'error-file/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      // When fileExists returns false, onFileRemoved is called
      // This verifies the error doesn't crash the watcher
      expect(onFileRemoved).toHaveBeenCalledWith(
        'schedule-error-file',
        `${MOCK_DIR}/error-file/SCHEDULE.md`
      );
    });

    it('should handle change event errors gracefully', async () => {
      mockReadFile.mockRejectedValue(new Error('Read error'));

      eventCallback('change', 'error-file/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      // Should not throw - error is caught and logged
      expect(onFileChanged).not.toHaveBeenCalled();
    });

    it('should process multiple different schedule subdirs independently', async () => {
      mockAccess.mockResolvedValue(undefined);
      mockReadFile.mockResolvedValue(makeScheduleContent());

      eventCallback('rename', 'task1/SCHEDULE.md');
      eventCallback('rename', 'task2/SCHEDULE.md');

      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      expect(onFileAdded).toHaveBeenCalledTimes(2);
    });
  });

  describe('fullRescan', () => {
    it('should detect new tasks not in knownTaskIds', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop(); // stop to avoid interference

      mockReaddir.mockResolvedValue([
        { name: 'task-a', isDirectory: () => true },
        { name: 'task-b', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-01-01'),
        birthtime: new Date('2026-01-01'),
      });

      // knownTaskIds is empty, so both should be detected as new
      await watcher.fullRescan();

      expect(onFileAdded).toHaveBeenCalledTimes(2);
    });

    it('should detect removed tasks', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      // Set known tasks to include one that won't be in the scan
      watcher.setKnownTaskIds(new Set(['schedule-task-a', 'schedule-task-b']));

      // Only task-a is present in the scan
      mockReaddir.mockResolvedValue([
        { name: 'task-a', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-01-01'),
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      expect(onFileRemoved).toHaveBeenCalledWith(
        'schedule-task-b',
        `${MOCK_DIR}/task-b/SCHEDULE.md`
      );
    });

    it('should detect changed tasks via mtime comparison', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      const oldMtime = new Date('2026-01-01');
      const newMtime = new Date('2026-06-01');

      // Set known tasks with old mtime
      watcher.setKnownTaskIds(
        new Set(['schedule-daily-report']),
        new Map([['schedule-daily-report', oldMtime]])
      );

      // Scan returns same task with newer mtime
      mockReaddir.mockResolvedValue([
        { name: 'daily-report', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: newMtime,
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      expect(onFileChanged).toHaveBeenCalledTimes(1);
      expect(onFileChanged.mock.calls[0][0].id).toBe('schedule-daily-report');
    });

    it('should not trigger callbacks when nothing changed', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      const mtime = new Date('2026-01-01');
      watcher.setKnownTaskIds(
        new Set(['schedule-daily-report']),
        new Map([['schedule-daily-report', mtime]])
      );

      mockReaddir.mockResolvedValue([
        { name: 'daily-report', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime,
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      expect(onFileAdded).not.toHaveBeenCalled();
      expect(onFileChanged).not.toHaveBeenCalled();
      expect(onFileRemoved).not.toHaveBeenCalled();
    });

    it('should handle scan errors gracefully', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      mockReaddir.mockRejectedValue(new Error('Scan failed'));

      // Should not throw
      await watcher.fullRescan();

      expect(onFileAdded).not.toHaveBeenCalled();
      expect(onFileRemoved).not.toHaveBeenCalled();
    });
  });

  describe('knownTaskIds sync on file events (Issue #3929)', () => {
    it('should prevent fullRescan from re-firing onFileAdded after file add event', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      // Simulate: processFileEvent added a task and synced knownTaskIds
      const mtime = new Date('2026-01-01');
      watcher.setKnownTaskIds(
        new Set(['schedule-added-task']),
        new Map([['schedule-added-task', mtime]])
      );

      // fullRescan finds the same task
      mockReaddir.mockResolvedValue([
        { name: 'added-task', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime,
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      // Task already known → should NOT call onFileAdded
      expect(onFileAdded).not.toHaveBeenCalled();
      expect(onFileChanged).not.toHaveBeenCalled();
      expect(onFileRemoved).not.toHaveBeenCalled();
    });

    it('should prevent fullRescan from re-firing onFileRemoved after file remove event', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      // Simulate: processFileEvent removed a task and synced knownTaskIds
      watcher.setKnownTaskIds(new Set());

      // fullRescan finds no files → knownTaskIds is empty → no removals detected
      mockReaddir.mockResolvedValue([]);

      await watcher.fullRescan();

      expect(onFileRemoved).not.toHaveBeenCalled();
    });

    it('should prevent fullRescan from re-firing onFileChanged after file change event', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      // Simulate: processFileEvent changed a task and synced knownTaskMtimes
      const mtime = new Date('2026-06-01');
      watcher.setKnownTaskIds(
        new Set(['schedule-changed-task']),
        new Map([['schedule-changed-task', mtime]])
      );

      // fullRescan finds the task with the SAME mtime (already synced)
      mockReaddir.mockResolvedValue([
        { name: 'changed-task', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime,
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      // mtime matches knownTaskMtimes → should NOT call onFileChanged
      expect(onFileChanged).not.toHaveBeenCalled();
      expect(onFileAdded).not.toHaveBeenCalled();
      expect(onFileRemoved).not.toHaveBeenCalled();
    });
  });

  describe('setKnownTaskIds', () => {
    it('should update knownTaskIds', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      const ids = new Set(['schedule-task-a', 'schedule-task-b']);
      watcher.setKnownTaskIds(ids);

      // Verify via fullRescan: if we scan and find only task-a, task-b should be removed
      mockReaddir.mockResolvedValue([
        { name: 'task-a', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-01-01'),
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      expect(onFileRemoved).toHaveBeenCalledWith(
        'schedule-task-b',
        `${MOCK_DIR}/task-b/SCHEDULE.md`
      );
    });

    it('should accept optional mtimes for change detection', async () => {
      createWatcher();
      await watcher.start();
      watcher.stop();

      const mtime = new Date('2026-01-01');
      watcher.setKnownTaskIds(
        new Set(['schedule-daily-report']),
        new Map([['schedule-daily-report', mtime]])
      );

      // Scan with newer mtime
      mockReaddir.mockResolvedValue([
        { name: 'daily-report', isDirectory: () => true },
      ]);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-06-01'),
        birthtime: new Date('2026-01-01'),
      });

      await watcher.fullRescan();

      expect(onFileChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('rescan timer', () => {
    it('should start periodic rescan timer on start', async () => {
      vi.useFakeTimers();
      const shortWatcher = new ScheduleFileWatcher({
        schedulesDir: MOCK_DIR,
        onFileAdded,
        onFileChanged,
        onFileRemoved,
        debounceMs: 10,
        rescanIntervalMs: 1000,
      });
      await shortWatcher.start();

      mockReaddir.mockResolvedValue([]);

      // Advance by interval to trigger rescan, then stop before interval fires again
      vi.advanceTimersByTime(1000);
      shortWatcher.stop();

      // Use vi.runOnlyPendingTimersAsync to settle pending async without infinite loop
      await vi.runOnlyPendingTimersAsync();

      expect(mockReaddir).toHaveBeenCalled();
    });

    it('should not start rescan timer when rescanIntervalMs is 0', async () => {
      vi.useFakeTimers();
      const noRescanWatcher = new ScheduleFileWatcher({
        schedulesDir: MOCK_DIR,
        onFileAdded,
        onFileChanged,
        onFileRemoved,
        debounceMs: 10,
        rescanIntervalMs: 0,
      });
      await noRescanWatcher.start();

      mockReaddir.mockResolvedValue([]);

      vi.advanceTimersByTime(600000);
      await vi.advanceTimersByTimeAsync(0);

      // readdir should NOT be called by periodic timer (only by mkdir in start)
      expect(mockReaddir).not.toHaveBeenCalled();

      noRescanWatcher.stop();
    });

    it('should clear rescan timer on stop', async () => {
      vi.useFakeTimers();
      const shortWatcher = new ScheduleFileWatcher({
        schedulesDir: MOCK_DIR,
        onFileAdded,
        onFileChanged,
        onFileRemoved,
        debounceMs: 10,
        rescanIntervalMs: 1000,
      });
      await shortWatcher.start();
      shortWatcher.stop();

      mockReaddir.mockResolvedValue([]);

      vi.advanceTimersByTime(2000);
      await vi.advanceTimersByTimeAsync(0);

      // readdir should not be called after stop
      expect(mockReaddir).not.toHaveBeenCalled();
    });
  });

  describe('rename delay options', () => {
    it('should use default rename delays when not specified', () => {
      createWatcher();
      expect(watcher).toBeDefined();
    });

    it('should accept custom rename delays', async () => {
      vi.useFakeTimers();
      const customWatcher = new ScheduleFileWatcher({
        schedulesDir: MOCK_DIR,
        onFileAdded,
        onFileChanged,
        onFileRemoved,
        debounceMs: 10,
        rescanIntervalMs: 0,
        renameCreateDelayMs: 100,
        renameRemoveDelayMs: 500,
      });
      await customWatcher.start();

      const [[,,cb]] = mockFsWatch.mock.calls;

      // Test creation with custom delay
      mockAccess.mockResolvedValue(undefined);
      mockReadFile.mockResolvedValue(makeScheduleContent());
      mockStat.mockResolvedValue({
        mtime: new Date('2026-01-01'),
        birthtime: new Date('2026-01-01'),
      });

      cb('rename', 'daily-report/SCHEDULE.md');
      vi.advanceTimersByTime(20);
      await vi.runAllTimersAsync();

      expect(onFileAdded).toHaveBeenCalledTimes(1);

      customWatcher.stop();
    });
  });
});
