import { execFile as execFileCb, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AlicePaths, AlicePolicy } from '../config.js';
import type { ApprovalItem, ApprovalQueue } from '../core/approval.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';

const execFileAsync = promisify(execFileCb);

export const CUA_READ_ONLY_TOOLS = new Set([
  'list_apps',
  'list_windows',
  'get_window_state',
  'get_desktop_state',
  'get_browser_state',
  'verify_state',
  'check_permissions',
  'health_report',
  'get_config',
  'get_agent_cursor_state',
  'get_recording_state',
  'get_session',
  'list_sessions',
  'get_guide',
  'parse_visual_regions',
  'clipboard_read',
]);

export function isCuaMutatingTool(toolName: string): boolean {
  return !CUA_READ_ONLY_TOOLS.has(toolName.trim());
}

export interface CuaToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CuaAppInfo {
  name: string;
  pid: number;
  bundleId?: string;
}

export interface CuaWindowInfo {
  windowId: string; // serialized bigint — never coerce to lossy JS number
  pid: number;
  appName: string;
  title: string;
  bounds?: { x: number; y: number; width: number; height: number };
  isOnScreen?: boolean;
  minimized?: boolean;
}

export interface CuaToolCallOutput {
  ok: boolean;
  tool: string;
  text: string;
  isError: boolean;
  structured?: unknown;
  images: Array<{ mimeType: string; bytes: number; savedPath?: string; dataBase64?: string }>;
}

export interface CuaPermissionStatus {
  platform: NodeJS.Platform;
  accessibility: boolean;
  screenRecording: boolean;
  ready: boolean;
  resolvedMode: 'embedded' | 'daemon';
  appInstalled: boolean;
}

export interface CuaDriverSdkModule {
  CuaDriver: {
    connect?: (socketPath: string | undefined) => {
      isAvailable(): boolean;
      metadata(): Promise<{
        driverVersion: string;
        contractVersion: string;
        mcpProtocolVersion: string;
        embedded: boolean;
      }>;
      listToolsJson(): Promise<string>;
      listApps(input: unknown): Promise<{ apps: Array<{ name: string; pid: number; bundleId?: string }> }>;
      listWindows(input: unknown): Promise<{
        windows: Array<{
          windowId: bigint;
          pid: number;
          appName: string;
          title: string;
          bounds?: { x: number; y: number; width: number; height: number };
          isOnScreen?: boolean;
          minimized?: boolean;
        }>;
      }>;
      callTool(
        name: string,
        argumentsJson: string,
      ): Promise<{
        text?: string;
        isError?: boolean;
        structuredJson?: string;
        rawJson?: string;
        images?: Array<{ mimeType?: string; data?: Uint8Array | Buffer | string }>;
      }>;
      shutdown(): Promise<void>;
      uniffiDestroy?: () => void;
    };
    create(options?: { embedded?: boolean }): {
      isAvailable(): boolean;
      metadata(): Promise<{
        driverVersion: string;
        contractVersion: string;
        mcpProtocolVersion: string;
        embedded: boolean;
      }>;
      listToolsJson(): Promise<string>;
      listApps(input: unknown): Promise<{ apps: Array<{ name: string; pid: number; bundleId?: string }> }>;
      listWindows(input: unknown): Promise<{
        windows: Array<{
          windowId: bigint;
          pid: number;
          appName: string;
          title: string;
          bounds?: { x: number; y: number; width: number; height: number };
          isOnScreen?: boolean;
          minimized?: boolean;
        }>;
      }>;
      callTool(
        name: string,
        argumentsJson: string,
      ): Promise<{
        text?: string;
        isError?: boolean;
        structuredJson?: string;
        rawJson?: string;
        images?: Array<{ mimeType?: string; data?: Uint8Array | Buffer | string }>;
      }>;
      shutdown(): Promise<void>;
      uniffiDestroy?: () => void;
    };
  };
  ListAppsInput: { new: (opts: Record<string, unknown>) => unknown };
  ListWindowsInput: { new: (opts: Record<string, unknown>) => unknown };
  currentMacOsPermissionStatus?: () => { accessibility: boolean; screenRecording: boolean };
  requestMacOsPermissions?: () => { accessibility: boolean; screenRecording: boolean };
}

export interface CuaConnectorDeps {
  policy: AlicePolicy;
  paths?: AlicePaths;
  approvals?: ApprovalQueue;
  platform?: NodeJS.Platform;
  sdkLoader?: () => Promise<CuaDriverSdkModule>;
  cliLocator?: () => string | null;
  appInstalledChecker?: () => boolean;
}

function defaultFindStandaloneCli(): string | null {
  const candidates: string[] = [];
  const home = os.homedir();
  candidates.push(path.join(home, '.local', 'bin', 'cua-driver'));
  candidates.push(path.join(home, '.cua-driver', 'packages', 'current', 'cua-driver'));
  candidates.push('/usr/local/bin/cua-driver');
  candidates.push('/opt/homebrew/bin/cua-driver');
  if (process.platform === 'darwin') {
    candidates.push('/Applications/CuaDriver.app/Contents/MacOS/cua-driver');
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(whichCmd, ['cua-driver'], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

function defaultAppInstalledChecker(): boolean {
  return process.platform === 'darwin' && fs.existsSync('/Applications/CuaDriver.app');
}

async function defaultLoadCuaSdk(): Promise<CuaDriverSdkModule> {
  const mod = await import('@trycua/cua-driver');
  return mod as unknown as CuaDriverSdkModule;
}

function parsePermissionProbe(res: {
  text?: string;
  isError?: boolean;
  structuredJson?: string;
  rawJson?: string;
}): { accessibility: boolean; screenRecording: boolean; ready: boolean } {
  if (res.isError) {
    return { accessibility: false, screenRecording: false, ready: false };
  }
  const raw = res.structuredJson || res.rawJson || res.text || '';
  if (raw.toLowerCase().includes('permissions_pending')) {
    return { accessibility: false, screenRecording: false, ready: false };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pickBool = (keys: string[], fallback: boolean): boolean => {
      for (const k of keys) {
        if (typeof parsed[k] === 'boolean') return parsed[k] as boolean;
      }
      const nested = parsed.permissions as Record<string, unknown> | undefined;
      if (nested && typeof nested === 'object') {
        for (const k of keys) {
          if (typeof nested[k] === 'boolean') return nested[k] as boolean;
        }
      }
      return fallback;
    };
    const accessibility = pickBool(['accessibility', 'accessibility_granted', 'accessibilityGranted'], true);
    const screenRecording = pickBool(
      ['screenRecording', 'screen_recording', 'screen_recording_granted', 'screenRecordingGranted'],
      true,
    );
    return { accessibility, screenRecording, ready: accessibility && screenRecording };
  } catch {
    return { accessibility: true, screenRecording: true, ready: true };
  }
}

async function probeDaemonPermissions(
  driver: ReturnType<CuaDriverSdkModule['CuaDriver']['create']>,
): Promise<{ accessibility: boolean; screenRecording: boolean; ready: boolean }> {
  try {
    const res = await driver.callTool('check_permissions', '{}');
    return parsePermissionProbe(res);
  } catch {
    return { accessibility: false, screenRecording: false, ready: false };
  }
}

/**
 * Bundled Cua Driver Connector (`@trycua/cua-driver` native Rust SDK + optional standalone `cua-driver` CLI).
 *
 * Key architecture guarantees:
 * - `mode: 'auto'` uses `/Applications/CuaDriver.app` on macOS when installed so ONE permission grant
 *   works across Claude Code, Codex, Cursor, WorkBuddy, and Terminal — and falls back seamlessly to
 *   the bundled in-process Rust SDK (`embedded: true`) otherwise.
 * - Mutating UI actions can be staged through Alice's unified ApprovalQueue (`kind: 'cua_action'`)
 *   and checked by the Disclosure Gate before execution.
 */
export class CuaConnector implements VerifiableConnector {
  readonly name = 'cua';
  private readonly policy: AlicePolicy;
  private readonly paths?: AlicePaths;
  private readonly approvals?: ApprovalQueue;
  private readonly platform: NodeJS.Platform;
  private readonly sdkLoader: () => Promise<CuaDriverSdkModule>;
  private readonly cliLocator: () => string | null;
  private readonly appInstalledChecker: () => boolean;

  constructor(deps: CuaConnectorDeps) {
    this.policy = deps.policy;
    this.paths = deps.paths;
    this.approvals = deps.approvals;
    this.platform = deps.platform ?? process.platform;
    this.sdkLoader = deps.sdkLoader ?? defaultLoadCuaSdk;
    this.cliLocator = deps.cliLocator ?? defaultFindStandaloneCli;
    this.appInstalledChecker = deps.appInstalledChecker ?? defaultAppInstalledChecker;
  }

  findStandaloneCli(): string | null {
    return this.cliLocator();
  }

  isMacAppInstalled(): boolean {
    return this.platform === 'darwin' && this.appInstalledChecker();
  }

  /**
   * Resolves whether to run in-process (`embedded`) or via the macOS `CuaDriver.app` daemon (`daemon`).
   */
  resolveExecutionMode(): 'embedded' | 'daemon' {
    const mode = this.policy.cua?.mode;
    if (mode === 'embedded') return 'embedded';
    if (mode === 'daemon') return 'daemon';
    // Legacy policy flag override if mode wasn't explicitly set to auto
    if (mode === undefined && this.policy.cua?.preferEmbedded === true) return 'embedded';
    // Auto mode: prefer CuaDriver.app daemon on macOS when installed so grants work across all IDEs/WorkBuddy
    if (this.isMacAppInstalled()) return 'daemon';
    return 'embedded';
  }

  requiresApproval(toolName: string): boolean {
    if (!isCuaMutatingTool(toolName)) return false;
    return this.policy.cua?.requireApprovalForMutations ?? true;
  }

  private async withDriver<T>(
    fn: (driver: ReturnType<CuaDriverSdkModule['CuaDriver']['create']>, sdk: CuaDriverSdkModule) => Promise<T>,
  ): Promise<T> {
    const sdk = await this.sdkLoader();
    const configuredMode = this.policy.cua?.mode ?? 'auto';
    let driver: ReturnType<CuaDriverSdkModule['CuaDriver']['create']> | undefined;

    // Non-blocking fast path: if CuaDriver daemon is ALREADY running, attach to it in <1ms
    // (shares CuaDriver.app TCC permissions across all IDEs/WorkBuddy + draws agent cursor overlay)
    // WITHOUT calling create(undefined) which blocks the event loop for 15s launching the app.
    if (
      configuredMode !== 'embedded' &&
      !(configuredMode === 'auto' && this.policy.cua?.preferEmbedded === true) &&
      typeof sdk.CuaDriver.connect === 'function'
    ) {
      try {
        const candidate = sdk.CuaDriver.connect(undefined);
        let candidateHealthy = candidate.isAvailable();
        if (candidateHealthy && configuredMode === 'auto') {
          // A running CuaDriver.app daemon without macOS TCC grants still reports
          // isAvailable() === true, yet every tool call throws DriverError.Tool
          // ("permissions_pending"). Probe check_permissions and fall back to embedded SDK
          // whenever the daemon is not ready.
          const daemonPerms = await probeDaemonPermissions(candidate);
          if (!daemonPerms.ready) {
            candidateHealthy = false;
          }
        }
        if (candidateHealthy) {
          driver = candidate;
        } else {
          await candidate.shutdown().catch(() => undefined);
          if (typeof candidate.uniffiDestroy === 'function') candidate.uniffiDestroy();
        }
      } catch {
        // Fall through cleanly to embedded SDK (or explicit daemon launch if mode === 'daemon')
      }
    }

    if (!driver) {
      if (configuredMode === 'daemon') {
        driver = sdk.CuaDriver.create(undefined);
      } else {
        driver = sdk.CuaDriver.create({ embedded: true });
      }
    }

    try {
      return await fn(driver, sdk);
    } finally {
      await driver.shutdown().catch(() => undefined);
      if (typeof driver.uniffiDestroy === 'function') {
        driver.uniffiDestroy();
      }
    }
  }

  async checkPermissions(request = false): Promise<CuaPermissionStatus> {
    const resolvedMode = this.resolveExecutionMode();
    const appInstalled = this.isMacAppInstalled();
    if (this.platform !== 'darwin') {
      return {
        platform: this.platform,
        accessibility: true,
        screenRecording: true,
        ready: true,
        resolvedMode,
        appInstalled: false,
      };
    }
    const sdk = await this.sdkLoader();
    const status =
      request && sdk.requestMacOsPermissions
        ? sdk.requestMacOsPermissions()
        : sdk.currentMacOsPermissionStatus
          ? sdk.currentMacOsPermissionStatus()
          : { accessibility: false, screenRecording: false };
    return {
      platform: this.platform,
      accessibility: Boolean(status.accessibility),
      screenRecording: Boolean(status.screenRecording),
      ready: Boolean(status.accessibility && status.screenRecording),
      resolvedMode,
      appInstalled,
    };
  }

  async listTools(): Promise<{ driverVersion: string; embedded: boolean; tools: CuaToolSpec[] }> {
    return this.withDriver(async (driver) => {
      const [meta, rawTools] = await Promise.all([driver.metadata(), driver.listToolsJson()]);
      const parsed = JSON.parse(rawTools) as { tools?: CuaToolSpec[] } | CuaToolSpec[];
      const tools = Array.isArray(parsed) ? parsed : (parsed.tools ?? []);
      return { driverVersion: meta.driverVersion, embedded: meta.embedded, tools };
    });
  }

  async listApps(): Promise<CuaAppInfo[]> {
    return this.withDriver(async (driver, sdk) => {
      const out = await driver.listApps(sdk.ListAppsInput.new({}));
      return (out.apps ?? []).map((a) => ({
        name: a.name,
        pid: a.pid,
        bundleId: a.bundleId,
      }));
    });
  }

  async listWindows(filter?: { app?: string; pid?: number }): Promise<CuaWindowInfo[]> {
    return this.withDriver(async (driver, sdk) => {
      const out = await driver.listWindows(sdk.ListWindowsInput.new({}));
      const appFilter = filter?.app?.trim().toLowerCase();
      return (out.windows ?? [])
        .map((w) => ({
          windowId: String(w.windowId),
          pid: w.pid,
          appName: w.appName,
          title: w.title,
          bounds: w.bounds,
          isOnScreen: w.isOnScreen,
          minimized: w.minimized,
        }))
        .filter((w) => {
          if (filter?.pid !== undefined && w.pid !== filter.pid) return false;
          if (appFilter && !w.appName.toLowerCase().includes(appFilter)) return false;
          return true;
        });
    });
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    opts: { saveImagesDir?: string; includeBase64?: boolean } = {},
  ): Promise<CuaToolCallOutput> {
    const cleanName = toolName.trim();
    if (!cleanName) {
      throw new Error('Tool name is required.');
    }
    return this.withDriver(async (driver) => {
      const res = await driver.callTool(cleanName, JSON.stringify(args));
      let structured: unknown;
      const rawJson = res.structuredJson || res.rawJson;
      if (rawJson) {
        try {
          structured = JSON.parse(rawJson);
        } catch {
          structured = rawJson;
        }
      }

      const images: CuaToolCallOutput['images'] = [];
      if (Array.isArray(res.images) && res.images.length > 0) {
        if (opts.saveImagesDir) {
          fs.mkdirSync(opts.saveImagesDir, { recursive: true });
        }
        res.images.forEach((img, idx) => {
          const mimeType = img.mimeType || 'image/png';
          const buf =
            typeof img.data === 'string'
              ? Buffer.from(img.data, 'base64')
              : img.data
                ? Buffer.from(img.data)
                : Buffer.alloc(0);
          let savedPath: string | undefined;
          if (opts.saveImagesDir && buf.length > 0) {
            const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : 'png';
            savedPath = path.join(
              opts.saveImagesDir,
              `cua-${cleanName}-${Date.now()}-${idx}.${ext}`,
            );
            fs.writeFileSync(savedPath, buf);
          }
          images.push({
            mimeType,
            bytes: buf.length,
            savedPath,
            dataBase64: opts.includeBase64 ? buf.toString('base64') : undefined,
          });
        });
      }

      return {
        ok: !res.isError,
        tool: cleanName,
        text: res.text ?? '',
        isError: Boolean(res.isError),
        structured,
        images,
      };
    });
  }

  /**
   * Stages a mutating CUA desktop/browser action into Alice's unified ApprovalQueue (`cua_action`).
   * Runs the Disclosure Gate over typed text / clipboard payloads so private NDA terms can never
   * be pasted into an external desktop/browser app accidentally.
   */
  stageAction(params: {
    toolName: string;
    args: Record<string, unknown>;
    targetApp?: string;
    saveImagesDir?: string;
    includeBase64?: boolean;
  }): ApprovalItem {
    if (!this.approvals || !this.paths) {
      throw new Error('CuaConnector requires paths and approvals to stage mutating actions.');
    }
    const serialized = JSON.stringify(params.args);
    const disclosure = runDisclosureGate({
      paths: this.paths,
      policy: this.policy,
      text: serialized,
      destination: 'cua',
      sourceFiles: [],
    });

    return this.approvals.enqueue({
      kind: 'cua_action',
      channel: 'cua',
      recipient: params.targetApp?.trim() || params.toolName,
      subject: `cua:${params.toolName}`,
      body: `${params.toolName}(${serialized})`,
      metadata: {
        toolName: params.toolName,
        args: params.args,
        saveImagesDir: params.saveImagesDir,
        includeBase64: Boolean(params.includeBase64),
      },
      checks: { disclosure },
    });
  }

  async executeApproved(approvalId: string): Promise<{
    approval: ApprovalItem;
    result: CuaToolCallOutput;
  }> {
    if (!this.approvals) {
      throw new Error('CuaConnector requires approvals queue to execute approved actions.');
    }
    const item = this.approvals.get(approvalId);
    if (!item) throw new Error(`Approval item "${approvalId}" not found.`);
    if (item.kind !== 'cua_action') {
      throw new Error(`Approval "${approvalId}" is "${item.kind}", not "cua_action".`);
    }
    if (item.status !== 'approved') {
      throw new Error(`Approval "${approvalId}" must be approved first (current: ${item.status}).`);
    }

    const toolName = String(item.metadata.toolName ?? '');
    const args = (item.metadata.args as Record<string, unknown> | undefined) ?? {};
    const saveImagesDir =
      typeof item.metadata.saveImagesDir === 'string' ? item.metadata.saveImagesDir : undefined;
    const includeBase64 = Boolean(item.metadata.includeBase64);

    try {
      const result = await this.callTool(toolName, args, { saveImagesDir, includeBase64 });
      const executed = this.approvals.markExecuted(approvalId, {
        tool: toolName,
        ok: result.ok,
        imageCount: result.images.length,
        textPreview: result.text.slice(0, 240),
      });
      return { approval: executed, result };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.approvals.markFailed(approvalId, msg);
      throw err;
    }
  }

  buildMcpConfigSnippet(): {
    cliInstalled: boolean;
    command: string;
    args: string[];
    mcpServers: Record<string, { command: string; args: string[] }>;
  } {
    const cliPath = this.findStandaloneCli();
    const command = cliPath ?? 'cua-driver';
    return {
      cliInstalled: Boolean(cliPath),
      command,
      args: ['mcp'],
      mcpServers: {
        'cua-driver': {
          command,
          args: ['mcp'],
        },
      },
    };
  }

  async execStandaloneCli(args: string[]): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    cliPath: string;
  }> {
    const cliPath = this.findStandaloneCli();
    if (!cliPath) {
      throw new Error(
        'Standalone `cua-driver` binary not found on PATH. Run `alice cua install-cli` or use bundled `alice cua call <tool> <json>` directly.',
      );
    }
    try {
      const { stdout, stderr } = await execFileAsync(cliPath, args, {
        maxBuffer: 16 * 1024 * 1024,
      });
      return { exitCode: 0, stdout, stderr, cliPath };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? e.message ?? String(err),
        cliPath,
      };
    }
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (this.policy.cua?.enabled === false) {
      return makeDoctorResult(
        this.name,
        'disabled',
        'CUA Driver disabled in policy.yaml (set cua.enabled: true to activate).',
      );
    }

    const cliPath = this.findStandaloneCli();
    try {
      const { driverVersion, embedded, tools, daemonPerms } = await this.withDriver(async (driver) => {
        const [meta, rawTools] = await Promise.all([driver.metadata(), driver.listToolsJson()]);
        const parsed = JSON.parse(rawTools) as { tools?: CuaToolSpec[] } | CuaToolSpec[];
        const toolList = Array.isArray(parsed) ? parsed : (parsed.tools ?? []);
        const dPerms = !meta.embedded ? await probeDaemonPermissions(driver) : null;
        return {
          driverVersion: meta.driverVersion,
          embedded: meta.embedded,
          tools: toolList,
          daemonPerms: dPerms,
        };
      });

      const hostPerms = await this.checkPermissions(false);
      const perms: CuaPermissionStatus = daemonPerms
        ? {
            platform: this.platform,
            accessibility: daemonPerms.accessibility,
            screenRecording: daemonPerms.screenRecording,
            ready: daemonPerms.ready,
            resolvedMode: 'daemon',
            appInstalled: hostPerms.appInstalled,
          }
        : { ...hostPerms, resolvedMode: 'embedded' };

      const modeLabel = embedded ? 'embedded SDK' : 'CuaDriver.app daemon';

      if (!perms.ready) {
        const missing = [
          !perms.accessibility ? 'Accessibility' : null,
          !perms.screenRecording ? 'Screen Recording' : null,
        ].filter(Boolean);
        const grantTip = perms.appInstalled
          ? 'Run `cua-driver permissions grant` once — macOS grants CuaDriver.app across Claude, Codex, Cursor, WorkBuddy & Terminal.'
          : 'Grant Accessibility & Screen Recording to your terminal app (or install CuaDriver.app via `alice cua install-cli` so one grant covers all IDEs).';
        return makeDoctorResult(
          this.name,
          'misconfigured',
          `Bundled @trycua/cua-driver v${driverVersion} loaded (${tools.length} tools, ${modeLabel}), but macOS permissions missing: ${missing.join(', ')}.`,
          {
            driverVersion,
            toolCount: tools.length,
            mode: modeLabel,
            permissions: perms,
            standaloneCli: cliPath ?? 'not_installed',
            mutationApprovalGate: this.policy.cua?.requireApprovalForMutations ?? true,
          },
          grantTip,
        );
      }

      return makeDoctorResult(
        this.name,
        'ok',
        `Bundled @trycua/cua-driver v${driverVersion} ready (${tools.length} tools, ${modeLabel}${cliPath ? `, CLI: ${cliPath}` : ''}).`,
        {
          driverVersion,
          toolCount: tools.length,
          mode: modeLabel,
          permissions: perms,
          standaloneCli: cliPath ?? 'embedded_only',
          mutationApprovalGate: this.policy.cua?.requireApprovalForMutations ?? true,
        },
      );
    } catch (err) {
      return makeDoctorResult(
        this.name,
        'failed',
        `Failed to initialize bundled @trycua/cua-driver: ${err instanceof Error ? err.message : String(err)}`,
        { standaloneCli: cliPath ?? 'not_installed' },
        'Re-run `pnpm install` (or `alice cua install-cli`) to install the native CUA Driver binary for your OS/CPU.',
      );
    }
  }
}
