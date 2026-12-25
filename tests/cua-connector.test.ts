import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { CuaConnector, isCuaMutatingTool, type CuaDriverSdkModule } from '../src/connectors/cua.js';
import { ApprovalQueue } from '../src/core/approval.js';
import { initWorkspace } from '../src/core/workspace.js';

function createMockCuaSdk(opts: {
  accessibility?: boolean;
  screenRecording?: boolean;
} = {}): CuaDriverSdkModule {
  return {
    CuaDriver: {
      create: () => ({
        isAvailable: () => true,
        metadata: async () => ({
          driverVersion: '0.86.0',
          contractVersion: '0.10.0',
          mcpProtocolVersion: '2025-06-18',
          embedded: true,
        }),
        listToolsJson: async () =>
          JSON.stringify({
            tools: [
              { name: 'list_apps', description: 'List running apps' },
              { name: 'get_desktop_state', description: 'Capture desktop state' },
            ],
          }),
        listApps: async () => ({
          apps: [{ name: 'Safari', pid: 4242, bundleId: 'com.apple.Safari' }],
        }),
        listWindows: async () => ({
          windows: [
            {
              windowId: 9007199254740995n,
              pid: 4242,
              appName: 'Safari',
              title: 'WeHub',
              bounds: { x: 0, y: 0, width: 1200, height: 800 },
              isOnScreen: true,
            },
          ],
        }),
        callTool: async (name: string) => ({
          text: `Executed ${name}`,
          isError: false,
          structuredJson: JSON.stringify({ tool: name, ok: true }),
          images: [{ mimeType: 'image/png', data: Buffer.from([137, 80, 78, 71]) }],
        }),
        shutdown: async () => undefined,
        uniffiDestroy: () => undefined,
      }),
    },
    ListAppsInput: { new: (x) => x },
    ListWindowsInput: { new: (x) => x },
    currentMacOsPermissionStatus: () => ({
      accessibility: opts.accessibility ?? true,
      screenRecording: opts.screenRecording ?? true,
    }),
  };
}

describe('Bundled CUA Driver Connector (@trycua/cua-driver)', () => {
  it('loads the real bundled @trycua/cua-driver package and exposes its native tool catalog', async () => {
    const cua = new CuaConnector({ policy: defaultPolicy() });
    const { driverVersion, tools } = await cua.listTools();
    expect(driverVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(tools.length).toBeGreaterThanOrEqual(20);
    expect(tools.some((t) => t.name === 'list_apps')).toBe(true);
    expect(tools.some((t) => t.name === 'get_desktop_state')).toBe(true);
  });

  it('serializes bigint window IDs safely, saves screenshots, and reports permission doctor states', async () => {
    const policy = defaultPolicy();
    const okCua = new CuaConnector({
      policy,
      platform: 'darwin',
      sdkLoader: async () => createMockCuaSdk({ accessibility: true, screenRecording: true }),
      cliLocator: () => '/usr/local/bin/cua-driver',
    });

    const doc = await okCua.doctor();
    expect(doc.state).toBe('ok');
    expect(doc.summary).toContain('0.86.0');
    expect(doc.summary).toContain('2 tools');

    const windows = await okCua.listWindows({ app: 'safari' });
    expect(windows).toHaveLength(1);
    expect(windows[0].windowId).toBe('9007199254740995');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-cua-shots-'));
    const callRes = await okCua.callTool('get_desktop_state', {}, { saveImagesDir: tmpDir });
    expect(callRes.ok).toBe(true);
    expect(callRes.images).toHaveLength(1);
    expect(callRes.images[0].savedPath && fs.existsSync(callRes.images[0].savedPath)).toBe(true);
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // Missing Screen Recording permission on macOS -> misconfigured
    const missingPerm = new CuaConnector({
      policy,
      platform: 'darwin',
      sdkLoader: async () => createMockCuaSdk({ accessibility: true, screenRecording: false }),
      cliLocator: () => null,
    });
    const permDoc = await missingPerm.doctor();
    expect(permDoc.state).toBe('misconfigured');
    expect(permDoc.summary).toContain('Screen Recording');
  });

  it('auto-selects daemon mode when CuaDriver.app is installed, stages mutating UI actions via Disclosure Gate & executes on approve', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-cua-approval-'));
    const paths = resolveAlicePaths(ws);
    initWorkspace(paths);
    const policy = defaultPolicy();
    policy.disclosure.blocklistTerms = ['TOP_SECRET_NDA_CLIENT'];
    const approvals = new ApprovalQueue(paths, policy);

    const invokedTools: string[] = [];
    const baseSdk = createMockCuaSdk();
    const trackingSdk: CuaDriverSdkModule = {
      ...baseSdk,
      CuaDriver: {
        create: (opts) => {
          const inner = baseSdk.CuaDriver.create(opts);
          return {
            ...inner,
            callTool: async (name, argsJson) => {
              invokedTools.push(name);
              return inner.callTool(name, argsJson);
            },
          };
        },
      },
    };

    const cua = new CuaConnector({
      policy,
      paths,
      approvals,
      platform: 'darwin',
      sdkLoader: async () => trackingSdk,
      cliLocator: () => '/Users/test/.local/bin/cua-driver',
      appInstalledChecker: () => true,
    });

    // 1. Auto mode prefers CuaDriver.app daemon on macOS when installed
    expect(cua.resolveExecutionMode()).toBe('daemon');
    expect(isCuaMutatingTool('get_window_state')).toBe(false);
    expect(isCuaMutatingTool('type_text')).toBe(true);
    expect(cua.requiresApproval('get_window_state')).toBe(false);
    expect(cua.requiresApproval('type_text')).toBe(true);

    // 2. Disclosure Gate hard-blocks NDA blocklist terms even in CUA type_text!
    expect(() =>
      cua.stageAction({
        toolName: 'type_text',
        args: { text: 'Forwarding pricing for TOP_SECRET_NDA_CLIENT' },
        targetApp: 'WeChat',
      }),
    ).toThrow(/Disclosure gate blocked/);

    // 3. Clean mutating action stages -> approves -> executes -> records receipt
    const staged = cua.stageAction({
      toolName: 'type_text',
      args: { text: 'Can you confirm 3T vs 4T RAM and all-in price incl. tax?' },
      targetApp: 'WeChat',
    });
    expect(staged.kind).toBe('cua_action');
    expect(staged.status).toBe('pending');
    expect(invokedTools).toHaveLength(0);

    approvals.approve(staged.id, 'lucas');
    const executed = await cua.executeApproved(staged.id);
    expect(executed.approval.status).toBe('executed');
    expect(executed.result.ok).toBe(true);
    expect(invokedTools).toEqual(['type_text']);

    // 4. MCP config snippet
    const mcp = cua.buildMcpConfigSnippet();
    expect(mcp.cliInstalled).toBe(true);
    expect(mcp.mcpServers['cua-driver'].args).toEqual(['mcp']);

    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('falls back to embedded SDK when running daemon returns permissions_pending, and honors granted daemon over ungranted host IDE', async () => {
    const baseSdk = createMockCuaSdk({ accessibility: true, screenRecording: true });

    // Scenario A: running daemon is ungranted (throws DriverError.Tool permissions_pending),
    // while embedded SDK is granted. `auto` mode must fall back cleanly to embedded;
    // explicit `daemon` mode must accurately report `misconfigured`.
    const ungrantedDaemonSdk: CuaDriverSdkModule = {
      ...baseSdk,
      CuaDriver: {
        connect: () => ({
          ...baseSdk.CuaDriver.create(),
          metadata: async () => ({
            driverVersion: '0.86.0',
            contractVersion: '0.10.0',
            mcpProtocolVersion: '2025-06-18',
            embedded: false,
          }),
          callTool: async () => {
            throw new Error('DriverError.Tool: permissions_pending');
          },
        }),
        create: baseSdk.CuaDriver.create,
      },
    };

    const autoPolicy = defaultPolicy();
    autoPolicy.cua.mode = 'auto';
    const autoCua = new CuaConnector({
      policy: autoPolicy,
      platform: 'darwin',
      sdkLoader: async () => ungrantedDaemonSdk,
      appInstalledChecker: () => true,
    });
    const autoDoc = await autoCua.doctor();
    expect(autoDoc.state).toBe('ok');
    expect(autoDoc.summary).toContain('embedded SDK');
    const autoCall = await autoCua.callTool('list_apps', {});
    expect(autoCall.ok).toBe(true);

    const daemonOnlyPolicy = defaultPolicy();
    daemonOnlyPolicy.cua.mode = 'daemon';
    const daemonOnlyCua = new CuaConnector({
      policy: daemonOnlyPolicy,
      platform: 'darwin',
      sdkLoader: async () => ungrantedDaemonSdk,
      appInstalledChecker: () => true,
    });
    const daemonDoc = await daemonOnlyCua.doctor();
    expect(daemonDoc.state).toBe('misconfigured');
    expect(daemonDoc.summary).toContain('CuaDriver.app daemon');

    // Scenario B: WorkBuddy/IDE host process lacks TCC permissions, but CuaDriver.app daemon
    // IS granted -> `auto` mode stays on daemon and `doctor()` reports `ok`!
    const grantedDaemonSdk: CuaDriverSdkModule = {
      ...createMockCuaSdk({ accessibility: false, screenRecording: false }),
      CuaDriver: {
        connect: () => ({
          ...baseSdk.CuaDriver.create(),
          metadata: async () => ({
            driverVersion: '0.86.0',
            contractVersion: '0.10.0',
            mcpProtocolVersion: '2025-06-18',
            embedded: false,
          }),
          callTool: async (name) => ({
            text: name === 'check_permissions' ? '{"accessibility":true,"screen_recording":true}' : `Executed ${name}`,
            isError: false,
            structuredJson:
              name === 'check_permissions'
                ? JSON.stringify({ accessibility: true, screen_recording: true })
                : JSON.stringify({ ok: true }),
          }),
        }),
        create: baseSdk.CuaDriver.create,
      },
    };

    const ideCua = new CuaConnector({
      policy: autoPolicy,
      platform: 'darwin',
      sdkLoader: async () => grantedDaemonSdk,
      appInstalledChecker: () => true,
    });
    const ideDoc = await ideCua.doctor();
    expect(ideDoc.state).toBe('ok');
    expect(ideDoc.summary).toContain('CuaDriver.app daemon');
  });
});
