import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultPolicy } from '../src/config.js';
import { CuaConnector, type CuaDriverSdkModule } from '../src/connectors/cua.js';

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
});
