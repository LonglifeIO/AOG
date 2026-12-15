import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgySpawner,
  buildAgyArgs,
  classifyAgyError,
  extractEnvelope,
  isAllowedGeminiModel,
  parseAgyOutput,
  printTimeoutSeconds,
  parseAgyUsage,
  formatAgyQuota,
  agyQuotaLimits,
} from "../agents/agy.js";
import type { SpawnOptions } from "../agents/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures", name), "utf-8");

const base: SpawnOptions = { prompt: "line one\nline two", cwd: "/tmp/x", taskId: "t1" };
const ok = (stdout: string, stderr = "", exitCode = 0) => ({ stdout, stderr, exitCode });

describe("agy args", () => {
  it("always passes json output and --print-timeout", () => {
    const args = buildAgyArgs(base);
    expect(args.slice(0, 4)).toEqual(["-p", "line one\nline two", "--output-format", "json"]);
    const i = args.indexOf("--print-timeout");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("285s"); // 300s default minus 15s headroom
  });

  it("derives --print-timeout from the call timeout, with a 30s floor", () => {
    expect(printTimeoutSeconds(120_000)).toBe(105);
    expect(printTimeoutSeconds(10_000)).toBe(30);
    expect(buildAgyArgs({ ...base, timeout: 60_000 })).toContain("45s");
  });

  it("never passes --mode plan (it plans instead of answering) for read-only calls", () => {
    const args = buildAgyArgs({ ...base, readOnly: true, allowPermissionBypass: true });
    expect(args).not.toContain("--mode");
    expect(args).not.toContain("plan");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("passes --dangerously-skip-permissions only for write calls that allow bypass", () => {
    expect(buildAgyArgs({ ...base, allowPermissionBypass: true })).toContain("--dangerously-skip-permissions");
    expect(buildAgyArgs({ ...base, allowPermissionBypass: false })).not.toContain("--dangerously-skip-permissions");
  });

  it("passes --sandbox only for image calls", () => {
    expect(buildAgyArgs({ ...base, allowPermissionBypass: true, purpose: "image" })).toContain("--sandbox");
    expect(buildAgyArgs({ ...base, allowPermissionBypass: true })).not.toContain("--sandbox");
    expect(buildAgyArgs({ ...base, readOnly: true })).not.toContain("--sandbox");
  });

  it("passes --model only when given; no default pin", () => {
    expect(buildAgyArgs(base)).not.toContain("--model");
    expect(buildAgyArgs({ ...base, model: "gemini-4-neon-medium" })).toEqual(
      expect.arrayContaining(["--model", "gemini-4-neon-medium"])
    );
  });
});

describe("gemini-only model guard", () => {
  it.each([
    "gemini-4-neon-high",
    "gemini-4-carbon-low",
    "gemini-4-hydrogen-xhigh",
  ])("allows %s", (m) => expect(isAllowedGeminiModel(m)).toBe(true));

  it.each([
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
    "claude-opus-5-5-high",
    "claude-sonnet-5-5-low",
    "gpt-5.5",
    "Gemini-4-neon-high",
    "",
  ])("refuses %s", (m) => expect(isAllowedGeminiModel(m)).toBe(false));

  it("refuses a non-Gemini model before spawning anything", async () => {
    const result = await new AgySpawner().spawn({ ...base, model: "claude-opus-5-5-high" });
    expect(result.status).toBe("failed");
    expect(result.duration_ms).toBe(0);
    expect(result.result).toMatch(/model refused/);
  });
});

describe("agy envelope parser (live fixtures)", () => {
  it("maps SUCCESS to completed with response, tokens and conversation id", () => {
    const r = parseAgyOutput(ok(fixture("agy-research.json")), base, 100);
    expect(r.status).toBe("completed");
    expect(r.agent).toBe("gemini");
    expect(r.result).toContain("https://nodejs.org/");
    expect(r.cost.tokens_in).toBe(18672);
    expect(r.cost.tokens_out).toBe(1251);
    expect(r.session).toEqual({ id: "dbea419d-7b24-4720-be7a-050d9bc855a2", resumable: true });
    expect(r.warnings).toBeUndefined();
  });

  it("parses the plan-mode envelope (SUCCESS, but a plan, not an answer)", () => {
    const r = parseAgyOutput(ok(fixture("agy-ok.json")), base, 100);
    expect(r.status).toBe("completed");
    expect(r.result).toContain("implementation_plan.md");
  });

  it("surfaces stderr on an exit-0 success as a warning (denied tool calls land there)", () => {
    const r = parseAgyOutput(ok(fixture("agy-research.json"), "Permission denied for tool write_file\n"), base, 1);
    expect(r.status).toBe("completed");
    expect(r.warnings).toEqual(["agy stderr: Permission denied for tool write_file"]);
  });

  it("tolerates log lines before the JSON envelope", () => {
    const env = extractEnvelope(`some log line\n${fixture("agy-research.json")}`);
    expect(env?.status).toBe("SUCCESS");
  });
});

describe("agy failures (synthetic fixtures)", () => {
  it("quota error becomes one clear line", () => {
    const r = parseAgyOutput(ok(fixture("synthetic-agy-quota.json"), "", 1), base, 1);
    expect(r.status).toBe("failed");
    expect(r.result).toMatch(/^agy quota exhausted: /);
    expect(r.result).not.toContain("\n");
  });

  it("auth error (error as object) becomes one clear line", () => {
    const r = parseAgyOutput(ok(fixture("synthetic-agy-auth.json"), "", 1), base, 1);
    expect(r.status).toBe("failed");
    expect(r.result).toMatch(/^agy is not signed in: run `agy`/);
    expect(r.result).not.toContain("\n");
  });

  it.each(["ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"])(
    "status %s maps to failed",
    (status) => {
      const r = parseAgyOutput(ok(JSON.stringify({ status, response: "", error: "boom" })), base, 1);
      expect(r.status).toBe("failed");
      expect(r.result).toBe(`agy failed (${status}): boom`);
    }
  );

  it("non-JSON output fails with the first stderr line", () => {
    const r = parseAgyOutput({ stdout: "", stderr: "Error: unexpected thing\n at foo", exitCode: 2 }, base, 1);
    expect(r.status).toBe("failed");
    expect(r.result).toBe("agy failed (exit 2): Error: unexpected thing");
  });

  it("classifier passes unknown errors through without guessing", () => {
    expect(classifyAgyError("disk full")).toBe("agy failed (ERROR): disk full");
  });
});

describe("agy usage --json (quota preflight)", () => {
  it("parses the live fixture: Gemini group only, nothing exhausted", () => {
    const q = parseAgyUsage(fixture("agy-usage.json"));
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    expect(q.gemini.map((b) => b.window)).toEqual(["weekly", "5h"]);
    expect(q.gemini.every((b) => b.remaining_fraction > 0.9)).toBe(true);
    expect(q.exhausted).toBeNull();
    expect(formatAgyQuota(q)).toMatch(/^gemini seat quota \(Antigravity, from `agy usage`; not the Gemini app's limits\): weekly \d+\.\d% used, \d+\.\d% left \(resets .+\); 5h /);
  });

  it("labels agy's remaining fraction as left, and its complement as used", () => {
    const d = JSON.parse(fixture("agy-usage.json"));
    const [weekly, fiveH] = d.command.data.groups[0].buckets;
    weekly.remaining_fraction = 0.16420096158981323; // live agy reading, 2026-12-15
    weekly.reset_time = "2026-12-15T23:07:39Z";
    fiveH.remaining_fraction = 0.9818435311317444;
    fiveH.reset_time = "2026-12-15T18:47:58Z";
    const q = parseAgyUsage(JSON.stringify(d));
    expect(formatAgyQuota(q)).toBe(
      "gemini seat quota (Antigravity, from `agy usage`; not the Gemini app's limits): " +
        "weekly 83.6% used, 16.4% left (resets 2026-12-15T23:07:39Z); 5h 1.8% used, 98.2% left (resets 2026-12-15T18:47:58Z)",
    );
    // the step-down reads the same buckets as used percent
    const limits = agyQuotaLimits(q);
    expect(limits?.secondary).toMatchObject({ used_percent: 83.6, window_minutes: 10080, resets_at: "2026-12-15T23:07:39Z" });
    expect(limits?.primary).toMatchObject({ used_percent: 1.8, window_minutes: 300 });
  });

  it("flags an exhausted Gemini bucket", () => {
    const d = JSON.parse(fixture("agy-usage.json"));
    d.command.data.groups[0].buckets[1].remaining_fraction = 0;
    const q = parseAgyUsage(JSON.stringify(d));
    expect(q.ok && q.exhausted?.window).toBe("5h");
  });

  it("signed out (synthetic) → one-line auth error", () => {
    const q = parseAgyUsage("", 1, "Error: not signed in. Run agy to sign in.\n");
    expect(q).toEqual({ ok: false, error: expect.stringMatching(/^agy is not signed in/), kind: "auth" });
  });

  it("unexpected format → clear error rather than a guess", () => {
    const q = parseAgyUsage(JSON.stringify({ status: "SUCCESS", response: "", command: { data: { groups: [] } } }));
    expect(q).toEqual({ ok: false, error: expect.stringMatching(/no Gemini quota group/), kind: "unknown" });
  });

  it("non-JSON output with no recognisable reason → kind unknown (caller goes ahead)", () => {
    const q = parseAgyUsage("Gemini Models\tWeekly\t99%", 0, "");
    expect(q.ok).toBe(false);
    expect(!q.ok && q.kind).toBe("unknown");
  });

  it("quota error from agy usage → kind quota", () => {
    const q = parseAgyUsage("", 1, "RESOURCE_EXHAUSTED: quota reached");
    expect(!q.ok && q.kind).toBe("quota");
  });
});
