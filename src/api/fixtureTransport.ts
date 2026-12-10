/**
 * Fixture transport: serves recorded API responses from src/api/fixtures/<endpoint>/<tag>.json.
 *
 * Tests use it so `npm test` never calls the live API. Dev mock mode (MOCK_API_DATA=true) uses it with
 * the HTTP transport as a fallback for tags that have no fixture.
 */

import fs from 'fs/promises';
import path from 'path';
import type { ClashTransport } from './clashTransport.js';

export const DEFAULT_FIXTURE_DIR = 'src/api/fixtures';

export function createFixtureTransport({
  dir = DEFAULT_FIXTURE_DIR,
  fallback,
}: { dir?: string; fallback?: ClashTransport } = {}): ClashTransport {
  return {
    async get(endpoint, tag) {
      const file = path.join(dir, endpoint, `${tag}.json`);
      let content: string;
      try {
        content = await fs.readFile(file, 'utf-8');
      } catch {
        if (fallback) return fallback.get(endpoint, tag);
        return { ok: false, kind: 'notFound', reason: `No fixture ${endpoint}/${tag}.json` };
      }
      return { ok: true, data: JSON.parse(content) };
    },
  };
}
