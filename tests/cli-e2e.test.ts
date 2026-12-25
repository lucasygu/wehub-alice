import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const aliceRoot = path.resolve(currentDir, '..');
const tsxBin = path.join(aliceRoot, 'node_modules', '.bin', 'tsx');
const cliEntry = path.join(aliceRoot, 'src', 'cli.ts');

const tempDirs: string[] = [];

function runAliceCli(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(tsxBin, [cliEntry, ...args], {
      cwd: aliceRoot,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Alice CLI End-to-End Subprocess Verification', () => {
  it('runs init, doctor, bob context/draft, outreach gates, calendar slots, secrets (0600), approvals & plist', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-cli-e2e-'));
    tempDirs.push(dir);
    const ws = path.join(dir, 'workspace');

    // 1. init
    const initRes = runAliceCli(['init', '--workspace', ws, '--json']);
    expect(initRes.ok).toBe(true);
    const initJson = JSON.parse(initRes.stdout) as { rootDir: string; created: string[] };
    expect(initJson.rootDir).toBe(ws);
    expect(fs.existsSync(path.join(ws, 'public', 'profile.md'))).toBe(true);
    expect(fs.existsSync(path.join(ws, 'private', 'README.md'))).toBe(true);

    // Put a canary inside private/nda-terms.txt
    fs.writeFileSync(path.join(ws, 'private', 'nda-terms.txt'), 'CanaryUltraSecretCorp\n');

    // 2. bob context strictly returns public/ and never private/
    const ctxRes = runAliceCli(['bob', 'context', '--workspace', ws, '--json']);
    expect(ctxRes.ok).toBe(true);
    const ctxJson = JSON.parse(ctxRes.stdout) as { zone: string; sourceFiles: string[]; text: string };
    expect(ctxJson.zone).toBe('public');
    expect(ctxJson.sourceFiles.every((f) => f.startsWith('public/'))).toBe(true);
    expect(ctxJson.text).not.toContain('CanaryUltraSecretCorp');

    // 3. bob draft blocks NDA canary and passes clean text
    const blockedBob = runAliceCli([
      'bob',
      'draft',
      '--workspace',
      ws,
      '--text',
      'Looking for turbines for CanaryUltraSecretCorp',
      '--json',
    ]);
    expect(blockedBob.ok).toBe(false);
    expect(blockedBob.stderr).toContain('Disclosure gate blocked');

    const okBob = runAliceCli([
      'bob',
      'draft',
      '--workspace',
      ws,
      '--text',
      'We have 2028 North America 50MW gas power capacity; anonymized pitch first.',
      '--json',
    ]);
    expect(okBob.ok).toBe(true);
    const bobDraft = JSON.parse(okBob.stdout) as { approval: { id: string; status: string } };
    expect(bobDraft.approval.id).toMatch(/^ap_/);
    expect(bobDraft.approval.status).toBe('pending');

    // 4. outreach target + fact-with-source block + clean pass
    const tgtRes = runAliceCli([
      'outreach',
      'add-target',
      '--workspace',
      ws,
      '--company',
      'NorthGrid DC',
      '--contact',
      'Maya Lin',
      '--email',
      'maya@northgrid.example',
      '--source-url',
      'https://northgrid.example/campus',
      '--json',
    ]);
    expect(tgtRes.ok).toBe(true);

    const blockedEmail = runAliceCli([
      'outreach',
      'draft',
      '--workspace',
      ws,
      '--to',
      'maya@northgrid.example',
      '--subject',
      '50MW Q3 2027 Power',
      '--body',
      'Saw your 50MW project for Q3 2027.',
      '--json',
    ]);
    expect(blockedEmail.ok).toBe(false);
    expect(blockedEmail.stderr).toContain('Fact-with-source gate blocked');

    const okEmail = runAliceCli([
      'outreach',
      'draft',
      '--workspace',
      ws,
      '--to',
      'maya@northgrid.example',
      '--subject',
      '50MW Q3 2027 Power',
      '--body',
      'Saw your 50MW project for Q3 2027.',
      '--source-url',
      'https://northgrid.example/campus',
      '--json',
    ]);
    expect(okEmail.ok).toBe(true);

    // 5. approvals list + reject
    const listRes = runAliceCli(['approvals', '--status', 'pending', '--workspace', ws, '--json']);
    expect(listRes.ok).toBe(true);
    const listJson = JSON.parse(listRes.stdout) as { count: number };
    expect(listJson.count).toBe(2);

    const rejRes = runAliceCli([
      'reject',
      bobDraft.approval.id,
      '--workspace',
      ws,
      '--reason',
      'smoke_test_cleanup',
      '--json',
    ]);
    expect(rejRes.ok).toBe(true);

    // 6. calendar slots + linkedin status + doctor
    const calRes = runAliceCli(['calendar', 'slots', '--workspace', ws, '--count', '2', '--json']);
    expect(calRes.ok).toBe(true);
    expect((JSON.parse(calRes.stdout) as { slots: unknown[] }).slots).toHaveLength(2);

    const liRes = runAliceCli(['linkedin', 'status', '--workspace', ws, '--json']);
    expect(liRes.ok).toBe(true);

    const docRes = runAliceCli(['doctor', '--workspace', ws, '--json']);
    expect(docRes.ok).toBe(true);
    expect((JSON.parse(docRes.stdout) as { checks: unknown[] }).checks.length).toBeGreaterThanOrEqual(8);

    // 7. secret set writes 0600 secrets.json
    const secRes = runAliceCli(['secret', 'set', 'calcomApiKey', 'test_cal_key', '--workspace', ws, '--json']);
    expect(secRes.ok).toBe(true);
    const secretsFile = path.join(dir, 'secrets.json');
    expect(fs.statSync(secretsFile).mode & 0o777).toBe(0o600);

    // 8. daemon install-plist
    const plistOut = path.join(dir, 'alice.plist');
    const plistRes = runAliceCli([
      'daemon',
      'install-plist',
      '--workspace',
      ws,
      '--out',
      plistOut,
      '--json',
    ]);
    expect(plistRes.ok).toBe(true);
    expect(fs.readFileSync(plistOut, 'utf8')).toContain('ai.wehub.alice.daemon');
  }, 45_000);
});
