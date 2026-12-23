import fs from 'node:fs';
import path from 'node:path';
import {
  defaultPolicy,
  savePolicy,
  type AlicePaths,
  type AlicePolicy,
} from '../config.js';

export type ContextZone = 'public' | 'private';

export interface WorkspaceDocument {
  zone: ContextZone;
  relativePath: string;
  absolutePath: string;
  content: string;
}

export interface InitWorkspaceResult {
  rootDir: string;
  created: string[];
  skipped: string[];
}

const DEFAULT_PUBLIC_PROFILE = `# Public Company & Personal Profile (Outward-Safe)

> Everything in \`public/\` is explicitly approved to share with Bob (anonymized first)
> and in outward business introductions. NEVER put NDA client names, pricing floors,
> or private notes here — put those in \`private/\`.

## Who We Are
- Name:
- Role:
- Company:
- Role in Supply Chain (Direct OEM / Principal Buyer / DC Developer / Colo / Distributor / EPC / Broker):

## What We Offer (Verified Facts Only)
- Core capability / product:
- Regions served:
- Certifications / standards:
- Delivery windows:

## Outward Messaging Guidelines
- Tone: concise, factual, zero hype.
- Always request double opt-in before revealing company/contact identity on Bob.
`;

const DEFAULT_PUBLIC_MANDATES = `# Active Standing Mandates (Outward-Safe)

## Mandate 1
- Side: buy | sell | partner
- Summary:
- Hard constraints (Region, MW / GPU count, Certifications, Delivery window):
- Disclosure rule: anonymized pitch first; double opt-in required before naming us.
`;

const DEFAULT_PRIVATE_README = `# Private Local Context (HARD-BLOCKED FROM BOB & OUTBOUND)

Anything stored under \`private/\` stays strictly on your local machine.
Alice's Disclosure Gate hard-blocks any draft that references files from \`private/\`
or contains terms listed in \`policy.yaml\` (\`disclosure.blocklistTerms\`).

Good uses for \`private/\`:
- NDA-protected customer lists and pricing floors
- Raw call transcripts and internal strategy notes
- Local WeChat / email context captures before manual redaction
`;

export function initWorkspace(
  paths: AlicePaths,
  opts: { force?: boolean; policyOverrides?: Partial<AlicePolicy> } = {},
): InitWorkspaceResult {
  const created: string[] = [];
  const skipped: string[] = [];

  for (const dir of [paths.rootDir, paths.publicDir, paths.privateDir, paths.ledgerDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(dir);
    }
  }

  const writeIfMissing = (filePath: string, content: string) => {
    if (fs.existsSync(filePath) && !opts.force) {
      skipped.push(filePath);
      return;
    }
    fs.writeFileSync(filePath, content, 'utf8');
    created.push(filePath);
  };

  writeIfMissing(path.join(paths.publicDir, 'profile.md'), DEFAULT_PUBLIC_PROFILE);
  writeIfMissing(path.join(paths.publicDir, 'mandates.md'), DEFAULT_PUBLIC_MANDATES);
  writeIfMissing(path.join(paths.privateDir, 'README.md'), DEFAULT_PRIVATE_README);

  if (!fs.existsSync(paths.policyPath) || opts.force) {
    const base = defaultPolicy();
    const merged: AlicePolicy = {
      ...base,
      ...opts.policyOverrides,
    };
    savePolicy(paths, merged);
    created.push(paths.policyPath);
  } else {
    skipped.push(paths.policyPath);
  }

  return { rootDir: paths.rootDir, created, skipped };
}

export function isPathInZone(paths: AlicePaths, candidatePath: string, zone: ContextZone): boolean {
  const zoneRoot = path.resolve(zone === 'public' ? paths.publicDir : paths.privateDir);
  const resolved = path.resolve(
    path.isAbsolute(candidatePath) ? candidatePath : path.join(paths.rootDir, candidatePath),
  );
  const rel = path.relative(zoneRoot, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isPathInPrivateZone(paths: AlicePaths, candidatePath: string): boolean {
  if (isPathInZone(paths, candidatePath, 'private')) return true;
  const normalized = candidatePath.replace(/\\/g, '/').toLowerCase();
  return normalized.startsWith('private/') || normalized.includes('/private/');
}

function collectFilesRecursive(baseDir: string, currentDir: string, out: string[]): void {
  if (!fs.existsSync(currentDir)) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(baseDir, full, out);
    } else if (/\.(md|txt|ya?ml|json)$/i.test(entry.name)) {
      out.push(full);
    }
  }
}

export function readWorkspaceDocuments(
  paths: AlicePaths,
  zone: ContextZone,
): WorkspaceDocument[] {
  const zoneDir = zone === 'public' ? paths.publicDir : paths.privateDir;
  const files: string[] = [];
  collectFilesRecursive(zoneDir, zoneDir, files);
  files.sort();
  return files.map((absolutePath) => ({
    zone,
    relativePath: path.relative(paths.rootDir, absolutePath).replace(/\\/g, '/'),
    absolutePath,
    content: fs.readFileSync(absolutePath, 'utf8'),
  }));
}

export function buildPublicContextBundle(paths: AlicePaths): {
  text: string;
  sourceFiles: string[];
} {
  const docs = readWorkspaceDocuments(paths, 'public');
  return {
    text: docs.map((d) => `--- ${d.relativePath} ---\n${d.content.trim()}`).join('\n\n'),
    sourceFiles: docs.map((d) => d.relativePath),
  };
}
