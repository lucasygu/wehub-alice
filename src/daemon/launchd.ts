import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AlicePaths } from '../config.js';

export const ALICE_LAUNCHD_LABEL = 'ai.wehub.alice.daemon';

export function buildLaunchdPlist(opts: {
  nodePath?: string;
  aliceBinPath: string;
  paths: AlicePaths;
}): string {
  const nodeBin = opts.nodePath ?? process.execPath;
  const logDir = path.join(path.dirname(opts.paths.rootDir), 'logs');
  const stdoutLog = path.join(logDir, 'daemon.stdout.log');
  const stderrLog = path.join(logDir, 'daemon.stderr.log');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ALICE_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${opts.aliceBinPath}</string>
    <string>daemon</string>
    <string>start</string>
    <string>--workspace</string>
    <string>${opts.paths.rootDir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${stdoutLog}</string>
  <key>StandardErrorPath</key>
  <string>${stderrLog}</string>
</dict>
</plist>
`;
}

export function writeLaunchdPlist(opts: {
  aliceBinPath: string;
  paths: AlicePaths;
  targetPath?: string;
}): { plistPath: string; logDir: string } {
  const logDir = path.join(path.dirname(opts.paths.rootDir), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const plistPath =
    opts.targetPath ??
    path.join(os.homedir(), 'Library', 'LaunchAgents', `${ALICE_LAUNCHD_LABEL}.plist`);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, buildLaunchdPlist(opts), 'utf8');
  return { plistPath, logDir };
}
