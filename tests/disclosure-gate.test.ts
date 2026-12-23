import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { runDisclosureGate } from '../src/core/disclosure-gate.js';
import { initWorkspace, isPathInPrivateZone } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-disclosure-'));
  tempDirs.push(dir);
  const paths = resolveAlicePaths(path.join(dir, 'workspace'));
  initWorkspace(paths);
  return paths;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Two-Zone Workspace & Disclosure Gate', () => {
  it('blocks any source file inside private/ including traversal paths', () => {
    const paths = makeTempWorkspace();
    expect(isPathInPrivateZone(paths, 'private/crm.md')).toBe(true);
    expect(isPathInPrivateZone(paths, 'public/../private/crm.md')).toBe(true);
    expect(isPathInPrivateZone(paths, 'public/profile.md')).toBe(false);

    const res = runDisclosureGate({
      text: 'Looking for 50MW gas turbines in Texas for 2028.',
      destination: 'bob',
      sourceFiles: ['public/profile.md', 'public/../private/crm.md'],
      paths,
      policy: defaultPolicy(),
    });
    expect(res.passed).toBe(false);
    expect(res.findings.some((f) => f.code === 'private_source_file')).toBe(true);
  });

  it('blocks NDA canaries from private/nda-terms.txt, policy blocklist terms, and leaked secrets', () => {
    const paths = makeTempWorkspace();
    fs.writeFileSync(path.join(paths.privateDir, 'nda-terms.txt'), 'Project Aurora\nClientZeta\n');
    const policy = defaultPolicy();
    policy.disclosure.blocklistTerms = ['SecretPricingTier'];

    const ndaHit = runDisclosureGate({
      text: 'We are sourcing turbines for Project Aurora in Alberta.',
      destination: 'bob',
      sourceFiles: ['public/mandates.md'],
      paths,
      policy,
    });
    expect(ndaHit.passed).toBe(false);
    expect(ndaHit.findings.some((f) => f.code === 'private_canary_hit')).toBe(true);

    const policyHit = runDisclosureGate({
      text: 'Can offer SecretPricingTier on our FLOOR PRICE sheet.',
      destination: 'cold_email',
      sourceFiles: ['public/profile.md'],
      paths,
      policy,
    });
    expect(policyHit.passed).toBe(false);
    expect(policyHit.findings.some((f) => f.code === 'blocklist_term')).toBe(true);
    expect(policyHit.findings.some((f) => f.code === 'blocklist_pattern')).toBe(true);

    const secretHit = runDisclosureGate({
      text: 'Here is our URI postgresql://postgres:supersecret@db.example.com:5432/app',
      destination: 'bob',
      sourceFiles: ['public/profile.md'],
      paths,
      policy,
    });
    expect(secretHit.passed).toBe(false);
    expect(secretHit.findings.some((f) => f.code === 'secret_detected')).toBe(true);
  });

  it('blocks third-party email addresses in Bob messages unless explicitly allowed', () => {
    const paths = makeTempWorkspace();
    const policy = defaultPolicy();
    policy.profile.email = 'founder@myco.example';

    const leakedThirdParty = runDisclosureGate({
      text: 'Please connect me with buyer@othercorp.example for 2027 slots.',
      destination: 'bob',
      sourceFiles: ['public/mandates.md'],
      paths,
      policy,
    });
    expect(leakedThirdParty.passed).toBe(false);
    expect(leakedThirdParty.findings.some((f) => f.code === 'third_party_contact_in_bob_message')).toBe(
      true,
    );

    const cleanPublic = runDisclosureGate({
      text: 'We control 50MW gas power slots for 2028 delivery in North America; anonymized pitch first with double opt-in.',
      destination: 'bob',
      sourceFiles: ['public/profile.md', 'public/mandates.md'],
      paths,
      policy,
    });
    expect(cleanPublic.passed).toBe(true);
    expect(cleanPublic.findings).toHaveLength(0);
  });
});
