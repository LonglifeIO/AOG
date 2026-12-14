import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// No test may read the real ~/.codex: the codex step-down reads its limit
// windows before every codex call. Tests that need rollouts set CODEX_HOME
// to their own fixture folder (and restore this one), or pass `codexLimits`
// to AgentManager.
export default defineConfig({
  test: {
    env: { CODEX_HOME: mkdtempSync(join(tmpdir(), "aog-test-codex-home-")) },
  },
});
