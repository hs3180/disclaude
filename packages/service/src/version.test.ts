import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readServiceVersion, SERVICE_VERSION } from './version.js';

/**
 * Issue #5801: failure notices prefilled a feedback link with version 0.0.1 —
 * the hard-coded placeholder. SERVICE_VERSION must be the package's own
 * version (the root manifest the release build stamps), never the placeholder,
 * in a source checkout and in a built release tree alike.
 */
describe('SERVICE_VERSION (#5801)', () => {
  it('is the root package.json version, not the 0.0.1 placeholder', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(manifest.version).not.toBe('0.0.1');
    expect(SERVICE_VERSION).toBe(manifest.version);
    expect(SERVICE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('resolves the manifest relative to this file (dist/ reads the same package root)', () => {
    expect(readServiceVersion()).toBe(SERVICE_VERSION);
  });

  it('falls back to the placeholder only when the manifest cannot be read', () => {
    expect(readServiceVersion(new URL('./missing-package.json', import.meta.url))).toBe('0.0.1');
  });
});
