import crypto from 'node:crypto';
import { GoogleTokenProvider } from '../auth/google.js';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import type { AliceLedgers, MeetingRecord } from '../core/ledger.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';

export interface BusyInterval {
  startIso: string;
  endIso: string;
}

export interface ProposedSlot {
  startIso: string;
  endIso: string;
  label: string;
}

function formatSlotLabel(start: Date, end: Date, timeZone: string): string {
  try {
    const dayFmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    });
    const timeFmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    return `${dayFmt.format(start)}, ${timeFmt.format(start)}–${timeFmt.format(end)}`;
  } catch {
    return `${start.toISOString()} – ${end.toISOString()}`;
  }
}

function getLocalHourAndDay(date: Date, timeZone: string): { hour: number; minute: number; day: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const dayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    return {
      hour: Number(map.hour ?? 0),
      minute: Number(map.minute ?? 0),
      day: dayMap[map.weekday ?? 'Mon'] ?? 1,
    };
  } catch {
    return { hour: date.getUTCHours(), minute: date.getUTCMinutes(), day: date.getUTCDay() };
  }
}

export function computeFreeSlots(input: {
  busy: BusyInterval[];
  policy: AlicePolicy;
  from?: Date;
  daysAhead?: number;
  count?: number;
}): ProposedSlot[] {
  const cal = input.policy.calendar;
  const tz = input.policy.profile.timezone || 'America/Toronto';
  const durationMs = cal.slotDurationMinutes * 60_000;
  const bufferMs = cal.bufferMinutes * 60_000;
  const stepMs = 30 * 60_000;
  const maxSlots = input.count ?? 3;
  const daysAhead = input.daysAhead ?? 7;

  const busyRanges = input.busy.map((b) => ({
    start: new Date(b.startIso).getTime() - bufferMs,
    end: new Date(b.endIso).getTime() + bufferMs,
  }));

  const now = input.from ?? new Date();
  // Round up to next 30-minute boundary at least 2 hours out
  const cursorStart = Math.ceil((now.getTime() + 2 * 60 * 60_000) / stepMs) * stepMs;
  const endHorizon = now.getTime() + daysAhead * 24 * 60 * 60_000;

  const slots: ProposedSlot[] = [];
  for (let t = cursorStart; t + durationMs <= endHorizon && slots.length < maxSlots; t += stepMs) {
    const start = new Date(t);
    const end = new Date(t + durationMs);
    const localStart = getLocalHourAndDay(start, tz);
    const localEnd = getLocalHourAndDay(end, tz);

    if (!cal.workDays.includes(localStart.day)) continue;
    const startDecimal = localStart.hour + localStart.minute / 60;
    const endDecimal = localEnd.hour + localEnd.minute / 60;
    if (startDecimal < cal.workStartHour || endDecimal > cal.workEndHour || localEnd.day !== localStart.day) {
      continue;
    }

    const overlaps = busyRanges.some((b) => t < b.end && t + durationMs > b.start);
    if (overlaps) continue;

    // Avoid picking back-to-back slots in the same hour; spread across distinct times
    const tooCloseToPrevious = slots.some(
      (s) => Math.abs(new Date(s.startIso).getTime() - t) < 2 * 60 * 60_000,
    );
    if (tooCloseToPrevious) continue;

    slots.push({
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      label: formatSlotLabel(start, end, tz),
    });
  }

  return slots;
}

export function formatSchedulingSnippet(slots: ProposedSlot[], bookingUrl?: string): string {
  const lines = ['Here are a few times that work on my end:'];
  for (const s of slots) {
    lines.push(`- ${s.label}`);
  }
  if (bookingUrl?.trim()) {
    lines.push('', `Or grab any open slot directly here: ${bookingUrl.trim()}`);
  }
  return lines.join('\n');
}

/**
 * "Jarvis" Scheduling Connector — Google Calendar free/busy + Cal.com slots + meeting ledger.
 */
export class CalendarConnector implements VerifiableConnector {
  readonly name = 'calendar';
  private readonly paths?: AlicePaths;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly ledgers: AliceLedgers;
  private readonly fetchImpl: typeof fetch;
  private readonly googleTokens: GoogleTokenProvider;

  constructor(deps: {
    paths?: AlicePaths;
    policy: AlicePolicy;
    secrets: AliceSecrets;
    ledgers: AliceLedgers;
    fetchImpl?: typeof fetch;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.ledgers = deps.ledgers;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.googleTokens = new GoogleTokenProvider({
      secrets: deps.secrets,
      paths: deps.paths,
      purpose: 'calendar',
      fetchImpl: deps.fetchImpl,
    });
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    const provider = this.policy.calendar.provider;
    if (provider === 'none') {
      return makeDoctorResult(
        this.name,
        'disabled',
        'Calendar connector is disabled (calendar.provider = none); offline working-hours slot proposals still work.',
        { bookingUrl: this.policy.calendar.bookingUrl || null },
        'Run `alice auth calcom --stdin` or `alice auth google --enable-calendar` to connect live availability.',
      );
    }

    if (provider === 'google') {
      if (!this.googleTokens.hasCredentials()) {
        return makeDoctorResult(
          this.name,
          'misconfigured',
          'Google Calendar selected, but Google OAuth tokens are missing.',
          { provider },
          'Run `alice auth google --enable-calendar` to authenticate directly via Alice.',
        );
      }
      try {
        const token = await this.googleTokens.getAccessToken();
        const calId = encodeURIComponent(this.policy.calendar.calendarId || 'primary');
        const res = await this.fetchImpl(
          `https://www.googleapis.com/calendar/v3/calendars/${calId}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (!res.ok) {
          return makeDoctorResult(this.name, 'failed', `Google Calendar check failed (${res.status}).`, {
            provider,
          });
        }
        const json = (await res.json()) as { summary?: string; timeZone?: string };
        return makeDoctorResult(
          this.name,
          'ok',
          `Connected to Google Calendar "${json.summary ?? calId}"${this.googleTokens.hasAutoRefresh() ? ' (auto-refresh)' : ''}.`,
          { provider, summary: json.summary, timeZone: json.timeZone, autoRefresh: this.googleTokens.hasAutoRefresh() },
        );
      } catch (err) {
        return makeDoctorResult(
          this.name,
          'failed',
          `Google Calendar request failed: ${err instanceof Error ? err.message : String(err)}`,
          { provider },
        );
      }
    }

    if (provider === 'calcom') {
      if (!this.secrets.calcomApiKey) {
        return makeDoctorResult(
          this.name,
          'misconfigured',
          'Cal.com selected, but calcomApiKey (ALICE_CALCOM_API_KEY) is missing.',
          { provider },
        );
      }
      try {
        const res = await this.fetchImpl('https://api.cal.com/v2/me', {
          headers: { Authorization: `Bearer ${this.secrets.calcomApiKey}` },
        });
        if (!res.ok) {
          return makeDoctorResult(this.name, 'failed', `Cal.com auth failed (${res.status}).`, {
            provider,
          });
        }
        const json = (await res.json()) as { data?: { username?: string; email?: string } };
        return makeDoctorResult(
          this.name,
          'ok',
          `Connected to Cal.com account (${json.data?.username ?? json.data?.email ?? 'ok'}).`,
          { provider, username: json.data?.username, bookingUrl: this.policy.calendar.bookingUrl },
        );
      } catch (err) {
        return makeDoctorResult(
          this.name,
          'failed',
          `Cal.com request failed: ${err instanceof Error ? err.message : String(err)}`,
          { provider },
        );
      }
    }

    return makeDoctorResult(this.name, 'misconfigured', `Unsupported calendar provider: ${provider}`);
  }

  async fetchBusyIntervals(from = new Date(), daysAhead = 7): Promise<BusyInterval[]> {
    const to = new Date(from.getTime() + daysAhead * 24 * 60 * 60_000);
    const provider = this.policy.calendar.provider;

    // Include already-confirmed meetings in local ledger
    const localConfirmed: BusyInterval[] = this.ledgers.meetings
      .readAll()
      .filter((m) => m.status === 'confirmed')
      .map((m) => ({ startIso: m.startIso, endIso: m.endIso }));

    if (provider === 'google' && this.googleTokens.hasCredentials()) {
      const calId = this.policy.calendar.calendarId || 'primary';
      const token = await this.googleTokens.getAccessToken();
      const res = await this.fetchImpl('https://www.googleapis.com/calendar/v3/freeBusy', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          items: [{ id: calId }],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }>;
        };
        const remoteBusy = (json.calendars?.[calId]?.busy ?? []).map((b) => ({
          startIso: b.start,
          endIso: b.end,
        }));
        return [...localConfirmed, ...remoteBusy];
      }
    }

    return localConfirmed;
  }

  async proposeSlots(opts: { from?: Date; daysAhead?: number; count?: number } = {}): Promise<{
    provider: string;
    slots: ProposedSlot[];
    bookingUrl?: string;
    snippet: string;
  }> {
    const from = opts.from ?? new Date();
    const daysAhead = opts.daysAhead ?? 7;
    const count = opts.count ?? 3;
    const cal = this.policy.calendar;

    if (cal.provider === 'calcom' && this.secrets.calcomApiKey && cal.eventTypeId) {
      const to = new Date(from.getTime() + daysAhead * 24 * 60 * 60_000);
      const tz = this.policy.profile.timezone || 'America/Toronto';
      // Cal.com v2 `/v2/slots` with `cal-api-version: 2024-09-04` returns Google-conflict-checked slots
      const url = `https://api.cal.com/v2/slots?eventTypeId=${encodeURIComponent(
        cal.eventTypeId,
      )}&start=${encodeURIComponent(from.toISOString())}&end=${encodeURIComponent(
        to.toISOString(),
      )}&timeZone=${encodeURIComponent(tz)}`;
      const res = await this.fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${this.secrets.calcomApiKey}`,
          'cal-api-version': '2024-09-04',
        },
      });
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Record<string, Array<{ start?: string; time?: string }>> & {
            slots?: Record<string, Array<{ start?: string; time?: string }>>;
          };
        };
        const buckets = (json.data?.slots ?? json.data ?? {}) as Record<
          string,
          Array<{ start?: string; time?: string }>
        >;
        const durationMs = cal.slotDurationMinutes * 60_000;
        const flat: ProposedSlot[] = [];
        for (const daySlots of Object.values(buckets)) {
          if (!Array.isArray(daySlots)) continue;
          for (const entry of daySlots) {
            if (flat.length >= count) break;
            const rawTime = entry.start ?? entry.time;
            if (!rawTime) continue;
            const start = new Date(rawTime);
            // Spread proposed slots by at least 2 hours so the recipient gets varied options
            if (flat.some((s) => Math.abs(new Date(s.startIso).getTime() - start.getTime()) < 2 * 60 * 60_000)) {
              continue;
            }
            const end = new Date(start.getTime() + durationMs);
            flat.push({
              startIso: start.toISOString(),
              endIso: end.toISOString(),
              label: formatSlotLabel(start, end, tz),
            });
          }
          if (flat.length >= count) break;
        }
        if (flat.length > 0) {
          return {
            provider: 'calcom',
            slots: flat,
            bookingUrl: cal.bookingUrl || undefined,
            snippet: formatSchedulingSnippet(flat, cal.bookingUrl || undefined),
          };
        }
      }
    }

    const busy = await this.fetchBusyIntervals(from, daysAhead);
    const slots = computeFreeSlots({
      busy,
      policy: this.policy,
      from,
      daysAhead,
      count,
    });
    return {
      provider: cal.provider === 'none' ? 'manual' : cal.provider,
      slots,
      bookingUrl: cal.bookingUrl || undefined,
      snippet: formatSchedulingSnippet(slots, cal.bookingUrl || undefined),
    };
  }

  recordMeeting(input: {
    title: string;
    attendeeEmail: string;
    attendeeName?: string;
    startIso: string;
    endIso: string;
    status?: MeetingRecord['status'];
  }): MeetingRecord {
    const rec: MeetingRecord = {
      id: `mtg_${crypto.randomBytes(4).toString('hex')}`,
      title: input.title,
      attendeeEmail: input.attendeeEmail.toLowerCase(),
      attendeeName: input.attendeeName,
      startIso: input.startIso,
      endIso: input.endIso,
      bookingUrl: this.policy.calendar.bookingUrl || undefined,
      provider: this.policy.calendar.provider === 'none' ? 'manual' : this.policy.calendar.provider,
      status: input.status ?? 'confirmed',
      createdAt: new Date().toISOString(),
    };
    this.ledgers.meetings.append(rec);
    return rec;
  }
}
