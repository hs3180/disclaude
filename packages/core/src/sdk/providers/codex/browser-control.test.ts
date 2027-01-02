import { describe, expect, it } from 'vitest';
import { isStandaloneBrowserControlMarker } from './browser-control.js';

describe('isStandaloneBrowserControlMarker (#5796)', () => {
  it('matches a directive that is the whole message', () => {
    expect(isStandaloneBrowserControlMarker('::browser-complete{title="Checked sample page"}')).toBe(true);
    expect(isStandaloneBrowserControlMarker('::browser-complete{}')).toBe(true);
    expect(isStandaloneBrowserControlMarker('::browser-complete{title="x" url="https://example.test/a?b=1"}')).toBe(true);
  });

  it('ignores surrounding whitespace only', () => {
    expect(isStandaloneBrowserControlMarker('  ::browser-complete{title="x"}\n')).toBe(true);
    expect(isStandaloneBrowserControlMarker('\n::browser-complete{title="x"}\t ')).toBe(true);
  });

  it('does not match prose that quotes, shows or discusses the format', () => {
    expect(isStandaloneBrowserControlMarker('The page prints ::browser-complete{title="x"} when done.')).toBe(false);
    expect(isStandaloneBrowserControlMarker('`::browser-complete{title="x"}` is the completion marker.')).toBe(false);
    expect(isStandaloneBrowserControlMarker('```\n::browser-complete{title="x"}\n```')).toBe(false);
    expect(isStandaloneBrowserControlMarker('> ::browser-complete{title="x"}')).toBe(false);
    expect(isStandaloneBrowserControlMarker('::browser-complete{title="x"}\nDone checking.')).toBe(false);
    expect(isStandaloneBrowserControlMarker('Checked. ::browser-complete{title="x"}')).toBe(false);
  });

  it('does not match other directives, nested braces or empty names', () => {
    expect(isStandaloneBrowserControlMarker('::browser-start{title="x"}')).toBe(false);
    expect(isStandaloneBrowserControlMarker('browser-complete{title="x"}')).toBe(false);
    expect(isStandaloneBrowserControlMarker('::browser-complete{title="{"}')).toBe(false);
    expect(isStandaloneBrowserControlMarker('::browser-complete')).toBe(false);
    expect(isStandaloneBrowserControlMarker('')).toBe(false);
  });
});
