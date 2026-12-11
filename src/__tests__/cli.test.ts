import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { childEnv, runCli, runShell, resolveCli, shimTarget, setBillingMode, detectCli } from "../utils/cli.js";
import { _resetNoticesForTests } from "../utils/notices.js";

const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];

describe("childEnv billing", () => {
  beforeEach(() => _resetNoticesForTests());

  it("subscription mode strips the four provider keys (case-insensitive) and names them once", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = childEnv({}, { PATH: "p", ANTHROPIC_API_KEY: "a", openai_api_key: "b", OTHER: "c" }, "subscription");
    expect(env).toEqual({ PATH: "p", OTHER: "c" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain("ANTHROPIC_API_KEY, OPENAI_API_KEY");
    childEnv({}, { ANTHROPIC_API_KEY: "a" }, "subscription");
    expect(spy).toHaveBeenCalledTimes(1); // one-time notice
    spy.mockRestore();
  });

  it("inherit mode passes keys through", () => {
    const env = childEnv({}, { GEMINI_API_KEY: "g" }, "inherit");
    expect(env.GEMINI_API_KEY).toBe("g");
  });

  it("no notice when nothing was stripped", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    childEnv({}, { PATH: "p" }, "subscription");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("real child process does not see stripped keys", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      process.env[k] = `test-${k}`;
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setBillingMode("subscription");
    vi.restoreAllMocks();
  });

  const probe = `console.log(JSON.stringify(${JSON.stringify(KEYS)}.map(k => process.env[k] ?? null)))`;

  it("subscription: runCli child gets none of the keys", async () => {
    setBillingMode("subscription");
    const { stdout } = await runCli("node", ["-e", probe]);
    expect(JSON.parse(String(stdout))).toEqual([null, null, null, null]);
  });

  it("subscription: runShell child gets none of the keys", async () => {
    setBillingMode("subscription");
    const { stdout } = await runShell(`node -e "console.log(process.env.OPENAI_API_KEY ?? 'absent')"`);
    expect(String(stdout).trim()).toBe("absent");
  });

  it("inherit: child sees the keys", async () => {
    setBillingMode("inherit");
    const { stdout } = await runCli("node", ["-e", probe]);
    expect(JSON.parse(String(stdout))).toEqual(KEYS.map((k) => `test-${k}`));
  });

  it("multi-line arguments arrive intact", async () => {
    const arg = 'line one\nline "two" & 50% | <x>\nline three';
    const { stdout } = await runCli("node", ["-e", "console.log(JSON.stringify(process.argv[1]))", arg]);
    expect(JSON.parse(String(stdout))).toBe(arg);
  });
});

describe("cross-platform CLI resolution", () => {
  it("non-Windows: the bare binary name", () => {
    expect(resolveCli("codex", "linux", "/usr/bin")).toEqual({ file: "codex", prefixArgs: [] });
  });

  it("parses an npm cmd-shim target", () => {
    const shim = `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*`;
    const target = shimTarget("C:\\npm\\codex.cmd", shim);
    expect(target?.replace(/\\/g, "/")).toMatch(/npm\/node_modules\/@openai\/codex\/bin\/codex\.js$/);
  });

  it("returns null for a shim without a JS target", () => {
    expect(shimTarget("C:\\x\\tool.cmd", "@echo off\r\nnative.exe %*")).toBeNull();
  });

  it("detectCli: version string for node, null for a missing binary", async () => {
    expect(await detectCli("node")).toMatch(/^v\d+/);
    expect(await detectCli("aog-definitely-not-installed-xyz")).toBeNull();
  });
});
