/**
 * Single source of truth for the disclaude service version string.
 *
 * Extracted into its own file to avoid circular/heavy imports
 * (e.g., index.ts barrel re-exports many modules that would pull
 * in unwanted dependencies at test time).
 *
 * #5801: the value is the installed package's own version — the root
 * package.json that scripts/build-git-release.mjs stamps into every release
 * tree (0.6.x) — read through createRequire so no barrel module loads. The
 * former hard-coded '0.0.1' placeholder leaked into the prefilled feedback
 * link of every failure notice. The placeholder remains only as a fallback
 * for a tree without a readable manifest, keeping the export a plain string.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER_VERSION = '0.0.1';

export function readServiceVersion(manifestUrl = new URL('../../../package.json', import.meta.url)): string {
  try {
    // packages/service/{src,dist}/version.ts → ../../../package.json is the
    // package root in a source checkout and in a built release tree alike.
    const manifest = createRequire(import.meta.url)(fileURLToPath(manifestUrl)) as { version?: unknown };
    const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
    return version || PLACEHOLDER_VERSION;
  } catch {
    return PLACEHOLDER_VERSION;
  }
}

export const SERVICE_VERSION = readServiceVersion();
