import { execFile as execFileCb, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AlicePolicy } from '../config.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';

const execFileAsync = promisify(execFileCb);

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
}

export interface CuaDriverSdkModule {
  CuaDriver: {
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
  platform?: NodeJS.Platform;
  sdkLoader?: () => Promise<CuaDriverSdkModule>;
  cliLocator?: () => string | null;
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

async function defaultLoadCuaSdk(): Promise<CuaDriverSdkModule> {
  const mod = await import('@trycua/cua-driver');
  return mod as unknown as CuaDriverSdkModule;
}

/**
 * Bundled Cua Driver Connector (`@trycua/cua-driver` native Rust SDK + optional standalone `cua-driver` CLI).
 * Gives Alice zero-setup background desktop/browser perception & computer-use tools on macOS, Linux, and Windows.
 */
export class CuaConnector implements VerifiableConnector {
  readonly name = 'cua';
  private readonly policy: AlicePolicy;
  private readonly platform: NodeJS.Platform;
  private readonly sdkLoader: () => Promise<CuaDriverSdkModule>;
  private readonly cliLocator: () => string | null;

  constructor(deps: CuaConnectorDeps) {
    this.policy = deps.policy;
    this.platform = deps.platform ?? process.platform;
    this.sdkLoader = deps.sdkLoader ?? defaultLoadCuaSdk;
    this.cliLocator = deps.cliLocator ?? defaultFindStandaloneCli;
  }

  findStandaloneCli(): string | null {
    return this.cliLocator();
  }

  private async withDriver<T>(
    fn: (driver: ReturnType<CuaDriverSdkModule['CuaDriver']['create']>, sdk: CuaDriverSdkModule) => Promise<T>,
  ): Promise<T> {
    const sdk = await this.sdkLoader();
    const embedded = this.policy.cua?.preferEmbedded ?? true;
    const driver = sdk.CuaDriver.create({ embedded });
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
    if (this.platform !== 'darwin') {
      return {
        platform: this.platform,
        accessibility: true,
        screenRecording: true,
        ready: true,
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
    };
  }

  async listTools(): Promise<{ driverVersion: string; tools: CuaToolSpec[] }> {
    return this.withDriver(async (driver) => {
      const [meta, rawTools] = await Promise.all([driver.metadata(), driver.listToolsJson()]);
      const parsed = JSON.parse(rawTools) as { tools?: CuaToolSpec[] } | CuaToolSpec[];
      const tools = Array.isArray(parsed) ? parsed : (parsed.tools ?? []);
      return { driverVersion: meta.driverVersion, tools };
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
      const [{ driverVersion, tools }, perms] = await Promise.all([
        this.listTools(),
        this.checkPermissions(false),
      ]);

      if (!perms.ready) {
        const missing = [
          !perms.accessibility ? 'Accessibility' : null,
          !perms.screenRecording ? 'Screen Recording' : null,
        ].filter(Boolean);
        return makeDoctorResult(
          this.name,
          'misconfigured',
          `Bundled @trycua/cua-driver v${driverVersion} loaded (${tools.length} tools), but macOS permissions missing: ${missing.join(', ')}.`,
          {
            driverVersion,
            toolCount: tools.length,
            permissions: perms,
            standaloneCli: cliPath ?? 'not_installed',
          },
          'Grant Accessibility & Screen Recording to your terminal app (or run `alice cua permissions --request`).',
        );
      }

      return makeDoctorResult(
        this.name,
        'ok',
        `Bundled @trycua/cua-driver v${driverVersion} ready (${tools.length} tools${cliPath ? `, standalone CLI: ${cliPath}` : ', embedded SDK mode'}).`,
        {
          driverVersion,
          toolCount: tools.length,
          permissions: perms,
          standaloneCli: cliPath ?? 'embedded_only',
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
