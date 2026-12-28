// omp: a CLI that is its own ACP agent (`omp acp`), so no bridge, no npm and no Node. The fake `omp` on PATH
// runs test/mock-agent.mjs as MOCK_VARIANT=omp, the shape measured on omp 19.8.15 (backends.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { BACKENDS, BACKEND_IDS, isNative, probeLogin, resumeCommand } from "../../src/agent/backends.ts";
import { createRuntime } from "../../src/agent/runtime.ts";
import type { Spawner } from "../../src/types.ts";
import { defaultSettings } from "../../src/ui/fake-catalog.ts";
import { createTranslator } from "../../src/zotero/translate.ts";
import { createNodeSpawner } from "../node-spawner.ts";
import { cleanupTemp, collect, fakeBin, tempDir, textOf } from "./helpers.ts";

after(cleanupTemp);

const MOCK = fileURLToPath(new URL("../mock-agent.mjs", import.meta.url));

/** A spawner whose PATH holds only a fake `omp` (and the system dirs): no node, no npm. Every `run` is recorded. */
function setup(env: Record<string, string> = {}) {
  const dir = tempDir();
  const dump = `${dir}/dump.json`;
  const bin = fakeBin({ omp: `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(MOCK)} "$@"` });
  const native = createNodeSpawner({ graceMs: 500, baseEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: tempDir("zmc-home-"), MOCK_VARIANT: "omp", MOCK_DUMP: dump, ...env } });
  const ran: string[][] = [];
  const spawner: Spawner = { ...native, run: async (c, a, o) => { ran.push([c, ...a]); return native.run(c, a, o); } };
  const runtime = createRuntime({ spawner, bridgeDir: `${dir}/never-installed` });
  return { dir, dump, bin, runtime, ran, spawner };
}

describe("omp backend", () => {
  it("is a built-in backend run as `omp acp`, with no bridge package", () => {
    assert.ok(BACKEND_IDS.includes("omp"));
    const spec = BACKENDS.omp;
    assert.ok(isNative(spec) && !("pkg" in spec));
    assert.deepEqual(spec.acpArgs, ["acp"]);
    assert.deepEqual([spec.modelVia, spec.effortVia, spec.briefVia, spec.permissionModes, spec.compacts, spec.apiKeyVars], ["config_option", "config_option", "first-prompt", true, false, []]);
    assert.ok(spec.lockedArgs?.includes("--no-tools"));
  });

  it("detect: ready when the CLI is on PATH, even with no Node; else the install hint", async () => {
    const { runtime, ran } = setup();
    const st = (await runtime.detect()).find((s) => s.id === "omp");
    assert.deepEqual(st, { id: "omp", label: "omp", available: true });
    assert.ok(!ran.some(([c, ...a]) => /omp$/.test(c!) && a[0] === "auth"), "no login probe: omp runs on its own configured providers");

    const empty = createRuntime({ spawner: createNodeSpawner({ baseEnv: { PATH: "/usr/bin:/bin", HOME: tempDir() } }), bridgeDir: tempDir() });
    const missing = (await empty.detect()).find((s) => s.id === "omp");
    assert.equal(missing?.available, false);
    assert.match(missing?.reason ?? "", /omp\.sh/);
  });

  it("probeLogin says nothing for omp (it runs on its own configured providers)", async () => {
    const spawner = { baseEnv: async () => ({}), spawn: async () => { throw new Error("no"); }, run: async () => { throw new Error("must not run"); } };
    assert.deepEqual(await probeLogin(spawner, {}, "omp", "/x/omp"), {});
  });

  it("starts `omp acp` directly: config-option models, default/plan modes, thinking levels, brief on the first prompt", async () => {
    const { dir, dump, runtime, ran } = setup();
    const s = await runtime.start({ backend: "omp", cwd: dir, brief: "Use zotero-cli for the library." });
    try {
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      assert.deepEqual(seen.argv, ["acp"]);
      assert.ok(!ran.some(([c]) => /\b(npm|node)$/.test(c!)), "no bridge install, no node lookup: " + JSON.stringify(ran));
      assert.deepEqual(s.models().map((m) => m.id), ["zhipu-coding-plan/glm-5.3-flash", "zhipu-coding-plan/glm-4.6"]);
      assert.equal(s.currentModel(), "zhipu-coding-plan/glm-5.3-flash");
      assert.deepEqual(s.modes().map((m) => m.id), ["default", "plan"]);
      assert.equal(s.currentMode(), "default");
      assert.deepEqual(s.efforts().map((e) => e.id), ["off", "auto", "low", "medium", "high"]);
      assert.equal(s.currentEffort(), "high");
      assert.equal(s.canCompact, false);

      await s.setModel("zhipu-coding-plan/glm-4.6");
      assert.equal(s.currentModel(), "zhipu-coding-plan/glm-4.6");
      await s.setEffort("low");
      assert.equal(s.currentEffort(), "low");
      await s.setMode("plan");
      assert.equal(s.currentMode(), "plan");

      const c = collect(s);
      await s.prompt({ text: "SCENARIO:brief" });
      assert.match(textOf(c.events), /Use zotero-cli for the library\./);
    } finally {
      await s.close();
    }
  });

  it("a chat's saved model, mode and effort are applied at start", async () => {
    const { dir, runtime } = setup();
    const s = await runtime.start({ backend: "omp", cwd: dir, brief: "", model: "zhipu-coding-plan/glm-4.6", mode: "plan", effort: "low" });
    try {
      assert.deepEqual([s.currentModel(), s.currentMode(), s.currentEffort()], ["zhipu-coding-plan/glm-4.6", "plan", "low"]);
    } finally {
      await s.close();
    }
  });

  it("locked (Translate): omp keeps no session and starts no tools or configured MCP servers", async () => {
    const mcpDump = `${tempDir()}/mcp.json`;
    const { dir, dump, runtime } = setup({ MOCK_OMP_MCP_DUMP: mcpDump, MOCK_OMP_ACP_SERVERS: '["configured-server"]' });
    const chat = await runtime.start({ backend: "omp", cwd: dir, brief: "" });
    await chat.close();
    assert.deepEqual(JSON.parse(readFileSync(mcpDump, "utf8")), ["configured-server"]);

    const s = await runtime.start({ backend: "omp", cwd: dir, brief: "BRIEF", locked: true });
    await s.close();
    assert.deepEqual(JSON.parse(readFileSync(mcpDump, "utf8")), []);
    assert.deepEqual(JSON.parse(readFileSync(dump, "utf8")).argv, ["acp", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-session", "--no-lsp", "--config", "zotero-translate-omp.yml"]);
  });

  it("translates a slash command on the second turn of a warm session", async () => {
    const { dir, runtime } = setup();
    const translator = createTranslator({
      runtime, cwd: async () => dir, env: async () => ({}),
      settings: () => ({ ...defaultSettings(), backend: "omp", translateTo: "fr" }),
    });
    const say = async (text: string) => {
      let out = "";
      await translator.translate({ text, onText: (delta) => { out += delta; } });
      return out;
    };
    try {
      const first = await say("Hello");
      assert.equal(await say("/plan"), "[French] /plan");
      assert.equal(first, "[French] Hello");
      assert.equal(translator.stats().started, 1);
      assert.equal(translator.stats().session?.currentMode(), "default");
    } finally {
      await translator.dispose();
    }
  });

  it("a missing CLI at start says how to install it", async () => {
    const runtime = createRuntime({ spawner: createNodeSpawner({ baseEnv: { PATH: "/usr/bin:/bin", HOME: tempDir() } }), bridgeDir: tempDir() });
    await assert.rejects(runtime.start({ backend: "omp", cwd: tempDir(), brief: "" }), /omp\.sh/);
  });

  it("the terminal resume command is omp --resume", () => {
    assert.equal(resumeCommand("omp", "/Users/o'neil/Zotero Agent", "01a2ba2d-0000-7000-8000-000000000000"), `cd '/Users/o'\\''neil/Zotero Agent' && omp --resume 01a2ba2d-0000-7000-8000-000000000000`);
  });
});
