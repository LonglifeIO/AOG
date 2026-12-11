import { link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { AgentId, LimitKind } from "../agents/types.js";
import { defaultLedgerDir } from "./budget.js";

/**
 * Machine-wide seat state: $AOG_HOME/seats.json (default ~/.aog), shared by
 * every AOG server on the machine, because provider limits belong to the
 * account, not to one project.
 *
 * It holds only state AOG sets and clears itself: provider suspensions, the
 * single-probe lease and the last check. Manual disables are NOT here: they
 * live in config files a person edits, and AOG never writes them.
 *
 * - Every change is a read-modify-write under an exclusive lock file
 *   (seats.lock, created with O_EXCL; broken after 30 s as stale), written
 *   to a temp file and renamed into place, so readers never see a torn file.
 * - Reads take no lock.
 * - An unreadable seats.json fails open (as if empty) and is reported. The
 *   next write moves it aside to seats.json.corrupt-<time>. Deleting the file
 *   clears every suspension by hand.
 */

export interface Suspension {
  reason: LimitKind;
  detail: string;
  since: string; // ISO
  resets_at: string; // ISO; after this, a free check or one probe call
  reset_source: "provider" | "cooldown";
  cooldown_minutes: number; // the cooldown in force (used when the provider gives no reset)
  strikes: number; // probes that hit the limit again
}

export interface ProbeLease {
  call_id: string;
  pid: number;
  project: string;
  taken_at: string;
  expires_at: string;
}

export interface SeatRecord {
  suspended: Suspension | null;
  probe: ProbeLease | null;
  last_check: string | null;
  last_check_result: string | null;
}

export interface SeatsFile {
  version: 1;
  agents: Partial<Record<AgentId, SeatRecord>>;
}

const MIN = 60_000;
const emptyFile = (): SeatsFile => ({ version: 1, agents: {} });
const emptyRecord = (): SeatRecord => ({ suspended: null, probe: null, last_check: null, last_check_result: null });
const iso = (ms: number) => new Date(ms).toISOString();

const isoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "not a date");
const recordSchema = z.object({
  suspended: z
    .object({
      reason: z.enum(["provider_quota", "provider_auth"]),
      detail: z.string(),
      since: isoDate,
      resets_at: isoDate,
      reset_source: z.enum(["provider", "cooldown"]),
      cooldown_minutes: z.number().positive(),
      strikes: z.number().int().min(0),
    })
    .nullable(),
  probe: z
    .object({ call_id: z.string(), pid: z.number(), project: z.string(), taken_at: isoDate, expires_at: isoDate })
    .nullable(),
  last_check: isoDate.nullable(),
  last_check_result: z.string().nullable(),
});
const AGENTS = ["claude", "codex", "gemini"] as const;

/** Parse seats.json. A record that fails the schema is dropped and named in `invalid`. */
function parseSeats(raw: string): { seats: SeatsFile; invalid: string[] } {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || typeof parsed.agents !== "object" || parsed.agents === null) {
    throw new Error("not a seats file (no agents object)");
  }
  const seats: SeatsFile = { version: 1, agents: {} };
  const invalid: string[] = [];
  for (const agent of AGENTS) {
    if (parsed.agents[agent] === undefined) continue;
    const r = recordSchema.safeParse({ suspended: null, probe: null, last_check: null, last_check_result: null, ...parsed.agents[agent] });
    if (r.success) seats.agents[agent] = r.data;
    else invalid.push(`${agent} (${r.error.issues[0]?.path.join(".") || "record"}: ${r.error.issues[0]?.message})`);
  }
  return { seats, invalid };
}

export interface SuspendInput {
  reason: LimitKind;
  detail: string;
  providerReset: string | null; // ISO from the provider, if any
  probe: boolean; // this call was the recovery probe
  callId: string;
  baseCooldownMinutes: number;
  maxCooldownMinutes: number;
}

export type LeaseOutcome = "taken" | "held" | "not_suspended";

export class SeatStore {
  readonly path: string;
  readonly lockPath: string;

  constructor(
    private dir: string = defaultLedgerDir(),
    private opts: { staleLockMs?: number; lockWaitMs?: number } = {}
  ) {
    this.path = join(dir, "seats.json");
    this.lockPath = join(dir, "seats.lock");
  }

  /** Current state, without the lock. Missing file: empty. Unreadable: empty plus an error. */
  async read(): Promise<{ seats: SeatsFile; error: string | null }> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { seats: emptyFile(), error: null };
      return { seats: emptyFile(), error: `${this.path} unreadable: ${(e as Error).message}` };
    }
    try {
      const { seats, invalid } = parseSeats(raw);
      const error = invalid.length
        ? `${this.path}: invalid record for ${invalid.join(", ")}; treated as not suspended. AOG drops it on its next write.`
        : null;
      return { seats, error };
    } catch (e) {
      return {
        seats: emptyFile(),
        error: `${this.path} unreadable (${(e as Error).message.split("\n")[0]}); treated as empty. AOG moves it aside on its next write.`,
      };
    }
  }

  async record(agent: AgentId): Promise<SeatRecord> {
    return (await this.read()).seats.agents[agent] ?? emptyRecord();
  }

  /** Read-modify-write under the lock. fn changes `seats` in place and returns a value. */
  async update<T>(fn: (seats: SeatsFile) => T): Promise<T> {
    await mkdir(this.dir, { recursive: true });
    const token = await this.lock();
    try {
      let seats: SeatsFile;
      try {
        seats = parseSeats(await readFile(this.path, "utf-8")).seats;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          await rename(this.path, `${this.path}.corrupt-${Date.now()}`).catch(() => {});
        }
        seats = emptyFile();
      }
      const out = fn(seats);
      const tmp = `${this.path}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(seats, null, 2) + "\n", "utf-8");
      await rename(tmp, this.path);
      return out;
    } finally {
      // Release only our own lock: if it was broken as stale, it isn't ours any more.
      const held = await readFile(this.lockPath, "utf-8").catch(() => null);
      if (held === token) await unlink(this.lockPath).catch(() => {});
    }
  }

  /** Take the lock; returns the token written into it. */
  private async lock(): Promise<string> {
    const token = `${process.pid} ${randomUUID()}\n`;
    const staleMs = this.opts.staleLockMs ?? 30_000;
    const deadline = Date.now() + (this.opts.lockWaitMs ?? 5_000);
    for (;;) {
      try {
        const fh = await open(this.lockPath, "wx");
        await fh.writeFile(token);
        await fh.close();
        return token;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const s = await stat(this.lockPath).catch(() => null);
        if (s && Date.now() - s.mtimeMs > staleMs) {
          // Break it by renaming (only one process wins the rename), then make
          // sure what we moved really was stale: another process may have
          // replaced it with a live lock since our stat. If so, put it back.
          const aside = `${this.lockPath}.stale-${randomUUID()}`;
          if (await rename(this.lockPath, aside).then(() => true, () => false)) {
            const moved = await stat(aside).catch(() => null);
            if (moved && Date.now() - moved.mtimeMs <= staleMs) await link(aside, this.lockPath).catch(() => {});
            await unlink(aside).catch(() => {});
          }
          continue;
        }
        if (Date.now() > deadline) throw new Error(`${this.lockPath} is held by another AOG process`);
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  private static rec(seats: SeatsFile, agent: AgentId): SeatRecord {
    const r = seats.agents[agent] ?? emptyRecord();
    seats.agents[agent] = r;
    return r;
  }

  /**
   * Record a provider limit. Reset: the provider's time if it is in the
   * future, else now + cooldown. A probe that hits the limit again doubles
   * the cooldown (base × 2^strikes, capped). A non-probe hit never shortens
   * an existing suspension.
   */
  suspend(agent: AgentId, input: SuspendInput, now: number): Promise<Suspension> {
    return this.update((seats) => {
      const r = SeatStore.rec(seats, agent);
      const prev = r.suspended;
      const strikes = prev ? (input.probe ? prev.strikes + 1 : prev.strikes) : 0;
      const cooldown = Math.min(input.baseCooldownMinutes * 2 ** strikes, input.maxCooldownMinutes);
      const provider = input.providerReset && Date.parse(input.providerReset) > now ? input.providerReset : null;
      let resets_at = provider ?? iso(now + cooldown * MIN);
      let reset_source: Suspension["reset_source"] = provider ? "provider" : "cooldown";
      if (prev && !input.probe && Date.parse(prev.resets_at) > Date.parse(resets_at)) {
        resets_at = prev.resets_at;
        reset_source = prev.reset_source;
      }
      r.suspended = {
        reason: input.reason,
        detail: input.detail,
        since: prev?.since ?? iso(now),
        resets_at,
        reset_source,
        cooldown_minutes: cooldown,
        strikes,
      };
      // Clear the lease only if this call holds it (an expired lease may have been taken over).
      if (r.probe?.call_id === input.callId) r.probe = null;
      r.last_check = iso(now);
      r.last_check_result = input.probe ? `probe hit the limit again: ${input.detail}` : `call failed: ${input.detail}`;
      return r.suspended;
    });
  }

  /** A free check (agy usage) says the limit still holds until `resetsAt`. */
  extend(agent: AgentId, resetsAt: string, result: string, now: number): Promise<void> {
    return this.update((seats) => {
      const r = SeatStore.rec(seats, agent);
      if (!r.suspended) return;
      r.suspended.resets_at = resetsAt;
      r.suspended.reset_source = "provider";
      r.last_check = iso(now);
      r.last_check_result = result;
    });
  }

  /** Clear a suspension (free check showed capacity, or the probe succeeded). */
  clear(agent: AgentId, result: string, now: number): Promise<void> {
    return this.update((seats) => {
      const r = SeatStore.rec(seats, agent);
      r.suspended = null;
      r.probe = null;
      r.last_check = iso(now);
      r.last_check_result = result;
    });
  }

  /**
   * A call succeeded. It clears the suspension only if it was the probe, or
   * started after the suspension began (calls already in flight prove nothing).
   */
  async recordSuccess(agent: AgentId, call: { probe: boolean; startedAt: number }, now: number): Promise<boolean> {
    const { seats } = await this.read();
    const s = seats.agents[agent]?.suspended;
    if (!s) return false;
    if (!call.probe && call.startedAt <= Date.parse(s.since)) return false;
    return this.update((all) => {
      const r = SeatStore.rec(all, agent);
      if (!r.suspended) return false;
      if (!call.probe && call.startedAt <= Date.parse(r.suspended.since)) return false;
      r.suspended = null;
      r.probe = null;
      r.last_check = iso(now);
      r.last_check_result = call.probe ? "recovered: the probe call succeeded" : "recovered: a call succeeded";
      return true;
    });
  }

  /** Compare-and-set: take the probe lease if the seat is suspended and no live lease exists. */
  takeLease(agent: AgentId, lease: ProbeLease, now: number): Promise<LeaseOutcome> {
    return this.update((seats) => {
      const r = SeatStore.rec(seats, agent);
      if (!r.suspended) return "not_suspended";
      if (r.probe && Date.parse(r.probe.expires_at) > now) return "held";
      r.probe = lease;
      return "taken";
    });
  }

  /** Release the lease if this call still holds it. */
  async releaseLease(agent: AgentId, callId: string): Promise<void> {
    const { seats } = await this.read();
    if (seats.agents[agent]?.probe?.call_id !== callId) return;
    await this.update((all) => {
      const r = SeatStore.rec(all, agent);
      if (r.probe?.call_id === callId) r.probe = null;
    });
  }
}
