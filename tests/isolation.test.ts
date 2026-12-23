import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const aliceRoot = path.resolve(currentDir, '..');

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listTsFiles(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('Zero Bob Backend Coupling & Standalone Isolation Invariant', () => {
  it('never imports from Bob src/ or touches Bob Postgres/Supabase/Push internals', () => {
    const srcFiles = listTsFiles(path.join(aliceRoot, 'src'));
    expect(srcFiles.length).toBeGreaterThan(15);

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'relative import outside packages/alice', regex: /from\s+['"]\.\.\/\.\.\/\.\.\// },
      { label: 'Bob Postgres repo import', regex: /PostgresBobRepo|createDbPool|withTenantTransaction/ },
      { label: 'DATABASE_URL or Supabase direct coupling', regex: /DATABASE_URL|pooler\.supabase\.com|iyoophdqperpscwwctfa/ },
      { label: 'pg database driver import', regex: /from\s+['"]pg['"]/ },
      { label: 'Push npm package dependency', regex: /from\s+['"]@push\// },
    ];

    const violations: string[] = [];
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const { label, regex } of forbiddenPatterns) {
        if (regex.test(content)) {
          violations.push(`${path.relative(aliceRoot, file)}: matched ${label}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('declares zero Push or Postgres dependencies in packages/alice/package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(aliceRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps).not.toContain('pg');
    expect(deps).not.toContain('ioredis');
    expect(deps.some((d) => d.includes('push') || d.includes('supabase'))).toBe(false);
  });

  it('ships required standalone package files (bin, SKILL.md, README.md, LICENSE) with zero Bob files', () => {
    expect(fs.existsSync(path.join(aliceRoot, 'bin/alice.js'))).toBe(true);
    expect(fs.existsSync(path.join(aliceRoot, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(aliceRoot, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(aliceRoot, 'LICENSE'))).toBe(true);
    expect(fs.existsSync(path.join(aliceRoot, 'wrangler.jsonc'))).toBe(false);
    expect(fs.existsSync(path.join(aliceRoot, 'migrations'))).toBe(false);
  });
});
