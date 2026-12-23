import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AlicePolicy } from '../config.js';
import type { ExecFileLike } from '../connectors/imessage.js';
import { makeDoctorResult, type ConnectorDoctorResult } from '../core/verify.js';
import type { GatewayChannel, GatewayOutboundMessage } from './types.js';

const execFileAsync = promisify(execFile);

/**
 * Optional Push CLI Bridge — ZERO code or package dependency on Push.
 * Activates ONLY when `policy.gateway.push.enabled === true` AND a local `push` binary exists.
 */
export class PushBridgeChannel implements GatewayChannel {
  readonly name = 'gateway:push';
  readonly provider = 'push' as const;
  private readonly policy: AlicePolicy;
  private readonly execImpl: ExecFileLike;

  constructor(deps: { policy: AlicePolicy; execImpl?: ExecFileLike }) {
    this.policy = deps.policy;
    this.execImpl =
      deps.execImpl ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, { timeout: opts?.timeout ?? 10_000 });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });
  }

  isEnabled(): boolean {
    return this.policy.gateway.enabled && this.policy.gateway.push.enabled;
  }

  defaultRoomId(): string {
    return this.policy.gateway.push.sessionRef || this.policy.gateway.roomId;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.isEnabled()) {
      return makeDoctorResult(
        this.name,
        'disabled',
        'Optional Push bridge is disabled (Alice runs 100% standalone without Push).',
      );
    }
    try {
      const { stdout } = await this.execImpl('push', ['--version']);
      return makeDoctorResult(
        this.name,
        'ok',
        `Detected local Push CLI (${stdout.trim()}); optional Push session bridge ready.`,
        { version: stdout.trim(), sessionRef: this.defaultRoomId() || null },
      );
    } catch {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        'Optional Push bridge enabled, but `push` CLI was not found on PATH.',
        {},
        'Install Push or disable gateway.push.enabled in policy.yaml.',
      );
    }
  }

  async send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }> {
    const ref = msg.roomId || this.defaultRoomId();
    const args = ['session', 'post'];
    if (ref) args.push(ref);
    args.push('--body', msg.text, '--json');
    const { stdout } = await this.execImpl('push', args);
    let noteId: string | undefined;
    try {
      const parsed = JSON.parse(stdout) as { noteId?: string };
      noteId = parsed.noteId;
    } catch {
      // Best-effort parse
    }
    return { sent: true, externalMessageId: noteId };
  }
}
