/**
 * Derive `docs/configuration.md`'s provider capability cells through the production render lifecycle.
 *
 * The base payloads are the providers' documented ones in `testdata/documented/`. Small variants
 * are merged into a base payload, or supply a transcript for the base payload (Claude's appended
 * to the base Claude transcript, Antigravity's on its own), one at a time, and a provider is
 * capable when the base payload or any one of those variants renders the widget. The pair alone
 * decides whether a positive is shared (`✅`) or provider-only (`🔷`).
 */

import path from "node:path";
import type { ConfigSource, WidgetDescriptor } from "../src/config/types";
import { withRuntime } from "../src/platform/platformRuntime";
import type { PlatformRuntime } from "../src/platform/platformRuntime";
import { MockPlatformRuntime } from "../src/platform/mockPlatformRuntime";
import { ProviderRegistry } from "../src/providers/registry";
import type { AgentType } from "../src/providers/types";
import { createReadingStore, memoizeReadingStore } from "../src/readings/store";
import { scanAntigravityTranscript } from "../src/session/antigravityTranscript";
import { scanClaudeTranscript } from "../src/session/claudeTranscript";
import { TRANSCRIPT_SCAN_BUDGET_BYTES } from "../src/session/transcriptCursor";
import { getRegisteredWidgetTypes } from "../src/widgets/catalog";
import { commandReading } from "../src/widgets/commandRunner";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLAUDE_PAYLOAD_PATH = path.join(REPO_ROOT, "testdata/documented/claude.json");
const CLAUDE_TRANSCRIPT_PATH = path.join(
  REPO_ROOT,
  "testdata/capabilities/claude-base-transcript.jsonl",
);
const ANTIGRAVITY_PAYLOAD_PATH = path.join(REPO_ROOT, "testdata/documented/antigravity.json");

// Fixed from the base data. Claude is one second after the final record of
// `testdata/capabilities/claude-base-transcript.jsonl`, its running `Agent` call; Antigravity is
// `reset_time - reset_in_seconds` of `quota.gemini-weekly`, the one bucket in
// `testdata/documented/antigravity.json`.
const PROVIDER_CLOCKS: Readonly<Record<AgentType, Date>> = Object.freeze({
  claude: new Date("2026-08-08T15:11:20.000Z"),
  antigravity: new Date("2026-06-29T20:07:32.000Z"),
});

const HOSTNAME = "fixture-host.example";
const LOAD_AVERAGE = [1.25, 0.75, 0.5] as const;
const BATTERY = "42%+";
const COMMAND_OUTPUT = "fixture command output\n";
const BRANCH = "fixture-main";

type CapabilitySymbol = "✅" | "➖" | "🔷";
type ProviderPair<T> = Readonly<Record<AgentType, T>>;

interface CapabilityVariantBase {
  readonly id: string;
  readonly provider: AgentType;
}

type CapabilityVariant =
  | (CapabilityVariantBase & {
      readonly kind: "payload-patch";
      readonly patch: Readonly<Record<string, unknown>>;
    })
  | (CapabilityVariantBase & {
      readonly kind: "transcript-append";
      readonly transcript: string;
    });

/**
 * Minimal variants for provider states absent from the documented base payloads and base Claude
 * transcript. Every variant is rendered against every registered widget; nothing restricts which
 * widgets a variant can light up.
 */
const CAPABILITY_VARIANTS: ReadonlyArray<CapabilityVariant> = Object.freeze([
  // `workspace.added_dirs` is documented at https://code.claude.com/docs/en/statusline; the docs
  // example sends `[]`, so this supplies one path.
  {
    id: "claude-added-dirs",
    provider: "claude",
    kind: "payload-patch",
    patch: { workspace: { added_dirs: ["/fixture/added-directory"] } },
  },
  // Claude Code writes `permission-mode` records to session transcripts (observed on Claude Code
  // 2.1.259; read by `applySessionMetadata` in `src/session/claudeTranscriptFold.ts`).
  {
    id: "claude-execution-mode",
    provider: "claude",
    kind: "transcript-append",
    transcript:
      '{"type":"permission-mode","permissionMode":"plan","timestamp":"2026-08-08T15:11:19.500Z"}\n',
  },
  // `exceeds_200k_tokens` is documented at https://antigravity.google/docs/cli/statusline; the docs
  // example sends `false`, so this flips it true.
  {
    id: "antigravity-flags",
    provider: "antigravity",
    kind: "payload-patch",
    patch: { exceeds_200k_tokens: true },
  },
  // `output_style.name` is documented at https://code.claude.com/docs/en/statusline; the docs
  // example sends `default`, so this sets a non-default style.
  {
    id: "claude-output-style",
    provider: "claude",
    kind: "payload-patch",
    patch: { output_style: { name: "concise" } },
  },
  // `sandbox.enabled` is documented at https://antigravity.google/docs/cli/statusline; the docs
  // example sends `false`, so this flips it true.
  {
    id: "antigravity-sandbox",
    provider: "antigravity",
    kind: "payload-patch",
    patch: { sandbox: { enabled: true } },
  },
  // Claude Code emits `Skill` `tool_use` blocks in session transcripts (observed on Claude Code
  // 2.1.259; read by `noteToolProvenance` in `src/session/claudeTranscriptFold.ts`).
  {
    id: "claude-skills",
    provider: "claude",
    kind: "transcript-append",
    transcript:
      '{"type":"assistant","timestamp":"2026-08-08T15:11:19.500Z","message":{"content":[{"type":"tool_use","id":"capability-skill","name":"Skill","input":{"skill":"capability-fixture"}}]}}\n',
  },
  // Antigravity writes paired `PLANNER_RESPONSE` tool calls (`run_command`, `update_steps`,
  // `read_file` on `SKILL.md`, `call_mcp_tool`), `GENERIC` results, and `CHECKPOINT` compaction
  // records to session transcripts (verified on agy 1.6.1; read by `scanAntigravityTranscript` in
  // `src/session/antigravityTranscript.ts`).
  {
    id: "antigravity-tools",
    provider: "antigravity",
    kind: "transcript-append",
    transcript: [
      '{"step_index":1,"type":"USER_INPUT","created_at":"2026-09-01T22:57:40Z","content":"Run echo hi."}',
      '{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-09-01T22:57:41Z","model":"gemini-4-neon-high","input_tokens":12000,"output_tokens":350,"cache_read_tokens":42000,"tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"echo hi\\"","WaitMsBeforeAsync":"5000","toolSummary":"\\"Echo hi\\""}},{"name":"update_steps","args":{"steps":"[{\\"title\\":\\"Run echo\\",\\"status\\":\\"in_progress\\"}]"}},{"name":"read_file","args":{"Path":"\\"/home/user/.agents/skills/capability-fixture/SKILL.md\\""}},{"name":"call_mcp_tool","args":{"ServerName":"\\"context7\\"","ToolName":"\\"resolve-library-id\\""}}]}',
      '{"step_index":3,"type":"GENERIC","status":"DONE","exit_code":0,"created_at":"2026-09-01T22:57:42Z","content":"Output:\\nhi\\n\\nCommand exited with code 0."}',
      '{"step_index":4,"type":"GENERIC","status":"DONE","created_at":"2026-09-01T22:57:42Z","content":"OK"}',
      '{"step_index":5,"type":"GENERIC","status":"DONE","created_at":"2026-09-01T22:57:42Z","content":"ok"}',
      '{"step_index":6,"type":"GENERIC","status":"DONE","created_at":"2026-09-01T22:57:42Z","content":"ok"}',
      '{"step_index":7,"type":"CHECKPOINT","created_at":"2026-09-01T22:57:43Z","input_tokens":120000,"output_tokens":1000,"cache_read_tokens":60000,"content":"# Resuming from a compaction"}',
      "",
    ].join("\n"),
  },
]);

interface CapabilityExemption {
  readonly symbols: ProviderPair<CapabilitySymbol>;
  readonly reason: string;
}

/**
 * Explicit structural exceptions to render derivation.
 *
 * Keep this list minimal. Adding an entry is a documentation decision, never a way to make a
 * fixture agree with an expected table.
 */
const CAPABILITY_EXEMPTIONS: Readonly<Record<string, CapabilityExemption>> = Object.freeze({
  // `spacer` is a compositor instruction whose renderer must return `[]`; a non-empty render would
  // turn flexible space into visible content, so provider support cannot be observed as text.
  spacer: Object.freeze({
    symbols: Object.freeze({ antigravity: "✅", claude: "✅" }),
    reason:
      "layout instruction; src/widgets/catalog/spacer.ts renderSpacer returns no content by design",
  }),
});

interface CapabilityRender {
  readonly fixture: string;
  readonly text: string;
}

interface ProviderCapabilityEvidence {
  readonly capable: boolean;
  readonly renders: ReadonlyArray<CapabilityRender>;
}

export interface ProviderCapabilityRow {
  readonly widget: string;
  readonly evidence: ProviderPair<ProviderCapabilityEvidence>;
  readonly symbols: ProviderPair<CapabilitySymbol>;
  readonly exemption?: CapabilityExemption;
}

interface ProviderHarness {
  readonly runtime: PlatformRuntime;
  readonly mock: MockPlatformRuntime;
  readonly registry: ProviderRegistry;
}

interface ProviderFixture {
  readonly name: string;
  readonly provider: AgentType;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly transcriptAppend?: string;
}

function wireObject(value: unknown, source: string): Readonly<Record<string, unknown>> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Readonly<Record<string, unknown>>;
  }
  throw new Error(`provider capability matrix: ${source} is not a JSON object`);
}

async function readJsonObject(filePath: string): Promise<Readonly<Record<string, unknown>>> {
  return wireObject(await Bun.file(filePath).json(), path.relative(REPO_ROOT, filePath));
}

function mergePayload(
  base: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const prior = merged[key];
    if (
      typeof prior === "object" &&
      prior !== null &&
      !Array.isArray(prior) &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      merged[key] = mergePayload(
        prior as Readonly<Record<string, unknown>>,
        value as Readonly<Record<string, unknown>>,
      );
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function descriptorFor(type: string): WidgetDescriptor {
  switch (type) {
    case "command":
      return { type, command: "fixture-command", timeout_ms: 100 };
    case "script":
      return { type, script: "fixture-script", timeout_ms: 100 };
    case "text":
      return { type, template: "fixture text" };
    default:
      return { type };
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function configFor(descriptor: WidgetDescriptor): ConfigSource {
  const fields = Object.entries(descriptor)
    .map(([key, value]) => {
      if (typeof value === "string") {
        return `${key} = ${tomlString(value)}`;
      }
      if (typeof value === "number" || typeof value === "boolean") {
        return `${key} = ${String(value)}`;
      }
      throw new Error(`provider capability matrix: unsupported '${key}' descriptor value`);
    })
    .join(", ");

  return {
    kind: "document",
    path: "/provider-capability-matrix.toml",
    content: `color = false
theme = { icons = "none" }

[powerline]
enabled = false

[layout]
drop_marker_only_rows = "never"
lines = [[{ ${fields} }]]
`,
  };
}

function makeHarness(provider: AgentType): ProviderHarness {
  const mock = new MockPlatformRuntime({
    env: {
      AGENT_STATUSBAR_CACHE_DIR: "/mock/cache",
      AGENT_STATUSBAR_GIT_BRANCH: BRANCH,
      ANTHROPIC_API_KEY: "fixture-api-key",
    },
    argv: ["bun", path.join(REPO_ROOT, "src/main.ts"), "statusline"],
    cwd: "/mock/cwd",
    terminalColumns: 161,
  });
  mock.setNow(PROVIDER_CLOCKS[provider]);
  mock.setExecResponse("sh", COMMAND_OUTPUT);
  mock.writeFileSync("/current/working/directory/AGENTS.md", "# fixture memory\n");
  mock.writeFileSync("/current/working/directory/CLAUDE.md", "# fixture memory\n");
  mock.writeFileSync("/home/user/my-project/AGENTS.md", "# fixture memory\n");
  mock.writeFileSync("/home/user/my-project/CLAUDE.md", "# fixture memory\n");

  const runtime = withRuntime(mock, {
    hostname: () => HOSTNAME,
    loadAverage: () => [...LOAD_AVERAGE],
  });
  return { runtime, mock, registry: new ProviderRegistry({ runtime }) };
}

async function renderOne(
  harness: ProviderHarness,
  provider: AgentType,
  payload: Readonly<Record<string, unknown>>,
  descriptor: WidgetDescriptor,
): Promise<string> {
  const rendered = await harness.registry.render({
    input: JSON.stringify(payload),
    agent: provider,
    configSource: configFor(descriptor),
  });
  if (rendered === "agent-statusbar" || rendered.includes("config ignored")) {
    throw new Error(
      `provider capability matrix: ${provider}/${descriptor.type} failed: ${JSON.stringify(rendered)}`,
    );
  }
  return rendered;
}

async function seedBattery(
  harness: ProviderHarness,
  provider: AgentType,
  payload: Readonly<Record<string, unknown>>,
): Promise<void> {
  const before = harness.mock.getBackgroundSpawns().length;
  const cold = await renderOne(harness, provider, payload, { type: "battery" });
  if (cold !== "") {
    throw new Error(`provider capability matrix: battery seed rendered ${JSON.stringify(cold)}`);
  }
  const spawn = harness.mock.getBackgroundSpawns()[before];
  const valueAfter = (flag: string): string | undefined => {
    const index = spawn?.indexOf(flag) ?? -1;
    return index >= 0 ? spawn?.[index + 1] : undefined;
  };
  const encoded = valueAfter("--input");
  if (encoded === undefined) {
    throw new Error("provider capability matrix: battery refresh omitted --input");
  }
  const generation = valueAfter("--generation");
  if (generation === undefined) {
    throw new Error("provider capability matrix: battery refresh omitted --generation");
  }
  const owner = valueAfter("--owner");
  if (owner === undefined) {
    throw new Error("provider capability matrix: battery refresh omitted --owner");
  }
  const input = wireObject(JSON.parse(encoded), "battery refresh input") as {
    readonly shell: string;
    readonly cwd: string;
    readonly intervalMs: number;
  };
  // Completes the handoff the cold render started, exactly as the `__refresh` child would.
  const published = await createReadingStore(harness.runtime, harness.runtime.now()).runHandoff(
    { ...commandReading(), collect: () => BATTERY },
    { input, generation, owner },
  );
  if (!published) {
    throw new Error("provider capability matrix: battery handoff did not publish");
  }
}

/**
 * Write an Antigravity variant's transcript alone at the base payload's `transcript_path`, and
 * advance its cursor to the end before measuring, as the Claude branch does.
 */
function seedAntigravityTranscript(harness: ProviderHarness, fixture: ProviderFixture): void {
  if (fixture.transcriptAppend === undefined) {
    return;
  }
  const transcriptPath = String(fixture.payload.transcript_path);
  harness.mock.writeFileSync(transcriptPath, fixture.transcriptAppend);
  const passes = Math.ceil(
    Buffer.byteLength(fixture.transcriptAppend, "utf8") / TRANSCRIPT_SCAN_BUDGET_BYTES,
  );
  for (let pass = 0; pass < passes; pass += 1) {
    const now = harness.runtime.now();
    scanAntigravityTranscript(
      { transcriptPath },
      {
        cwd: harness.runtime.cwd(),
        runtime: harness.runtime,
        now,
        readingStore: memoizeReadingStore(harness.runtime, now),
      },
    );
  }
}

async function renderFixture(
  fixture: ProviderFixture,
  claudeTranscript: string,
): Promise<ReadonlyMap<string, string>> {
  const harness = makeHarness(fixture.provider);
  if (fixture.provider === "antigravity") {
    seedAntigravityTranscript(harness, fixture);
  }
  if (fixture.provider === "claude") {
    const transcriptPath = String(fixture.payload.transcript_path);
    const transcript = `${claudeTranscript}${fixture.transcriptAppend ?? ""}`;
    harness.mock.writeFileSync(transcriptPath, transcript);

    // A cold scan can consume only 64 KiB. Advance the persisted cursor through the whole fixture
    // before measuring so late agent/skill/mode records cannot depend on widget iteration order.
    const passes = Math.ceil(Buffer.byteLength(transcript, "utf8") / TRANSCRIPT_SCAN_BUDGET_BYTES);
    for (let pass = 0; pass < passes; pass += 1) {
      const now = harness.runtime.now();
      scanClaudeTranscript(transcriptPath, {
        runtime: harness.runtime,
        now,
        readingStore: memoizeReadingStore(harness.runtime, now),
        apiDurationMs: (
          fixture.payload.cost as { readonly total_api_duration_ms?: number } | undefined
        )?.total_api_duration_ms,
      });
    }
  }

  await seedBattery(harness, fixture.provider, fixture.payload);
  const rendered = new Map<string, string>();
  for (const widget of getRegisteredWidgetTypes()) {
    rendered.set(
      widget,
      await renderOne(harness, fixture.provider, fixture.payload, descriptorFor(widget)),
    );
  }
  return rendered;
}

function symbolsFor(capable: ProviderPair<boolean>): ProviderPair<CapabilitySymbol> {
  if (capable.antigravity && capable.claude) {
    return { antigravity: "✅", claude: "✅" };
  }
  if (capable.antigravity) {
    return { antigravity: "🔷", claude: "➖" };
  }
  if (capable.claude) {
    return { antigravity: "➖", claude: "🔷" };
  }
  return { antigravity: "➖", claude: "➖" };
}

async function providerFixtures(): Promise<{
  readonly fixtures: ReadonlyArray<ProviderFixture>;
  readonly claudeTranscript: string;
}> {
  const [claudePayload, claudeTranscript, antigravityPayload] = await Promise.all([
    readJsonObject(CLAUDE_PAYLOAD_PATH),
    Bun.file(CLAUDE_TRANSCRIPT_PATH).text(),
    readJsonObject(ANTIGRAVITY_PAYLOAD_PATH),
  ]);

  const fixtures: Array<ProviderFixture> = [
    { name: "documented/antigravity.json", provider: "antigravity", payload: antigravityPayload },
    { name: "documented/claude.json", provider: "claude", payload: claudePayload },
  ];
  for (const variant of CAPABILITY_VARIANTS) {
    const base = variant.provider === "claude" ? claudePayload : antigravityPayload;
    if (variant.kind === "payload-patch") {
      fixtures.push({
        name: variant.id,
        provider: variant.provider,
        payload: mergePayload(base, variant.patch),
      });
    } else {
      fixtures.push({
        name: variant.id,
        provider: variant.provider,
        payload: base,
        transcriptAppend: variant.transcript,
      });
    }
  }
  return { fixtures, claudeTranscript };
}

/** Derive all registered widget/provider capability cells and retain their render evidence. */
export async function deriveProviderCapabilityMatrix(): Promise<
  ReadonlyArray<ProviderCapabilityRow>
> {
  const { fixtures, claudeTranscript } = await providerFixtures();
  const results = new Map<string, ReadonlyMap<string, string>>();
  for (const fixture of fixtures) {
    results.set(fixture.name, await renderFixture(fixture, claudeTranscript));
  }

  return getRegisteredWidgetTypes().map((widget) => {
    const evidence = {} as Record<AgentType, ProviderCapabilityEvidence>;
    for (const provider of ["antigravity", "claude"] as const) {
      const renders = fixtures
        .filter((fixture) => fixture.provider === provider)
        .map((fixture) => ({
          fixture: fixture.name,
          text: results.get(fixture.name)?.get(widget) ?? "",
        }));
      evidence[provider] = { capable: renders.some((render) => render.text !== ""), renders };
    }

    const exemption = CAPABILITY_EXEMPTIONS[widget];
    const derived = symbolsFor({
      antigravity: evidence.antigravity.capable,
      claude: evidence.claude.capable,
    });
    return {
      widget,
      evidence,
      symbols: exemption?.symbols ?? derived,
      ...(exemption ? { exemption } : {}),
    };
  });
}
