import crypto from 'node:crypto';
import type { AlicePolicy, CronJobConfig } from '../config.js';
import type { AliceLedgers, CronRunRecord } from '../core/ledger.js';

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const parts = field.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;

    let rangePart = part;
    let step = 1;
    if (part.includes('/')) {
      const [lhs, rhs] = part.split('/');
      rangePart = lhs;
      step = Number(rhs);
      if (!Number.isInteger(step) || step <= 0) return false;
    }

    if (rangePart === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }

    if (rangePart.includes('-')) {
      const [startStr, endStr] = rangePart.split('-');
      const start = Number(startStr);
      const end = Number(endStr);
      if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
      if (value >= start && value <= end && (value - start) % step === 0) return true;
      continue;
    }

    const exact = Number(rangePart);
    if (!Number.isInteger(exact) || exact < min || exact > max) continue;
    if (value === exact) return true;
  }
  return false;
}

/**
 * Standard 5-field cron matcher (`min hour dom month dow`) evaluated in the user's timezone.
 */
export function matchesCronExpression(expr: string, date: Date, timeZone?: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;

  let minute = date.getMinutes();
  let hour = date.getHours();
  let dom = date.getDate();
  let month = date.getMonth() + 1;
  let dow = date.getDay();

  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date);
      const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
      const dowMap: Record<string, number> = {
        Sun: 0,
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6,
      };
      minute = Number(map.minute ?? minute);
      hour = Number(map.hour ?? hour);
      dom = Number(map.day ?? dom);
      month = Number(map.month ?? month);
      dow = dowMap[map.weekday ?? ''] ?? dow;
    } catch {
      // Fallback to local runtime clock
    }
  }

  return (
    matchCronField(fields[0], minute, 0, 59) &&
    matchCronField(fields[1], hour, 0, 23) &&
    matchCronField(fields[2], dom, 1, 31) &&
    matchCronField(fields[3], month, 1, 12) &&
    matchCronField(fields[4], dow, 0, 6)
  );
}

export type CronTaskHandler = (job: CronJobConfig) => Promise<string>;

export class CronScheduler {
  private readonly policy: AlicePolicy;
  private readonly ledgers: AliceLedgers;
  private readonly handlers: Partial<Record<CronJobConfig['task'], CronTaskHandler>>;
  private timer?: ReturnType<typeof setInterval>;
  private lastFiredMinuteKey = new Map<string, string>();

  constructor(deps: {
    policy: AlicePolicy;
    ledgers: AliceLedgers;
    handlers: Partial<Record<CronJobConfig['task'], CronTaskHandler>>;
  }) {
    this.policy = deps.policy;
    this.ledgers = deps.ledgers;
    this.handlers = deps.handlers;
  }

  listJobs(): CronJobConfig[] {
    return this.policy.daemon.jobs;
  }

  async runJobNow(jobId: string): Promise<CronRunRecord> {
    const job = this.policy.daemon.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Cron job "${jobId}" not found.`);
    return this.executeJob(job);
  }

  async tick(now = new Date()): Promise<CronRunRecord[]> {
    const tz = this.policy.profile.timezone || 'America/Toronto';
    const minuteKey = now.toISOString().slice(0, 16);
    const ran: CronRunRecord[] = [];

    for (const job of this.policy.daemon.jobs) {
      if (!job.enabled) continue;
      if (this.lastFiredMinuteKey.get(job.id) === minuteKey) continue;
      if (!matchesCronExpression(job.schedule, now, tz)) continue;

      this.lastFiredMinuteKey.set(job.id, minuteKey);
      ran.push(await this.executeJob(job));
    }
    return ran;
  }

  private async executeJob(job: CronJobConfig): Promise<CronRunRecord> {
    const startedAt = new Date().toISOString();
    const handler = this.handlers[job.task];
    if (!handler) {
      const rec: CronRunRecord = {
        id: `cron_${crypto.randomBytes(4).toString('hex')}`,
        jobId: job.id,
        task: job.task,
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: false,
        summary: `No handler registered for task "${job.task}".`,
        error: 'missing_handler',
      };
      this.ledgers.cronRuns.append(rec);
      return rec;
    }

    try {
      const summary = await handler(job);
      const rec: CronRunRecord = {
        id: `cron_${crypto.randomBytes(4).toString('hex')}`,
        jobId: job.id,
        task: job.task,
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: true,
        summary,
      };
      this.ledgers.cronRuns.append(rec);
      return rec;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rec: CronRunRecord = {
        id: `cron_${crypto.randomBytes(4).toString('hex')}`,
        jobId: job.id,
        task: job.task,
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: false,
        summary: `Job "${job.id}" failed`,
        error: msg,
      };
      this.ledgers.cronRuns.append(rec);
      return rec;
    }
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
