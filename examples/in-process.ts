// Runs a small graph in-process, with no durable engine.
//
//   bun examples/in-process.ts
//
//   draft ──→ ◇ isLong ──long──→ summarize ─┐
//                    └──short─→ keep ───────┴─→ publish
//
// `publish` joins the two branches, so it runs once, after whichever branch
// the condition takes.

import {
  createWalker,
  type GraphSnapshot,
  type PersistenceAdapter,
  type StepRegistry,
} from "../src/index.js";

const graph: GraphSnapshot = {
  nodes: [
    { id: "draft", type: "copy", slug: "draft", config: { from: "text" } },
    { id: "isLong", type: "isLong", slug: "is_long", config: { max: 40 } },
    { id: "summarize", type: "summarize", slug: "summary", config: {} },
    { id: "keep", type: "keep", slug: "kept", config: {} },
    { id: "publish", type: "publish", slug: "publish", config: {} },
  ],
  edges: [
    { id: "e1", sourceNodeId: "draft", targetNodeId: "isLong" },
    {
      id: "e2",
      sourceNodeId: "isLong",
      sourceHandle: "long",
      targetNodeId: "summarize",
    },
    {
      id: "e3",
      sourceNodeId: "isLong",
      sourceHandle: "short",
      targetNodeId: "keep",
    },
    // Data edges: the branch nodes read the draft directly. Because they also
    // have an edge from the branching node, they still only run on their branch.
    { id: "e4", sourceNodeId: "draft", targetNodeId: "summarize" },
    { id: "e5", sourceNodeId: "draft", targetNodeId: "keep" },
    { id: "e6", sourceNodeId: "summarize", targetNodeId: "publish" },
    { id: "e7", sourceNodeId: "keep", targetNodeId: "publish" },
  ],
};

const steps: StepRegistry = {
  copy: {
    handler: async (config, input) => ({
      text: String(input.trigger[config.from as string]),
    }),
  },
  isLong: {
    branches: true,
    handler: async (config, input) => ({
      branch:
        String(input.steps.draft.text).length > Number(config.max)
          ? "long"
          : "short",
    }),
  },
  summarize: {
    handler: async (_config, input) => ({
      text: `${String(input.steps.draft.text).slice(0, 37)}...`,
    }),
  },
  keep: {
    handler: async (_config, input) => ({ text: input.steps.draft.text }),
  },
  publish: {
    // Direct predecessors are keyed by node id and by slug.
    handler: async (_config, input) => ({
      published: (input.steps.summary ?? input.steps.kept).text,
    }),
  },
};

// A run store in memory. A real app would read and write a database here.
const runs = new Map<
  string,
  { status: string; trigger: Record<string, unknown> }
>();
const log: string[] = [];

const persistence: PersistenceAdapter = {
  async loadRunData(runId) {
    const run = runs.get(runId);
    if (!run) throw new Error(`Run "${runId}" not found`);
    return { graphSnapshot: graph, triggerPayload: run.trigger };
  },
  async updateRunStatus(runId, status) {
    runs.get(runId)!.status = status;
    log.push(`run ${runId}: ${status}`);
  },
  async recordStepRunning(runId, nodeId) {
    log.push(`  ${nodeId}: running`);
  },
  async recordStepCompleted(runId, nodeId, _input, output, durationMs) {
    log.push(
      `  ${nodeId}: completed in ${durationMs}ms → ${JSON.stringify(output)}`,
    );
  },
  async recordStepFailed(runId, nodeId, _input, error) {
    log.push(`  ${nodeId}: failed (${String(error)})`);
  },
};

const orchestrate = createWalker({ persistence, steps });

for (const [runId, text] of [
  ["short-run", "Ship it."],
  [
    "long-run",
    "A walker runs each level of the graph in parallel, then the next one.",
  ],
]) {
  runs.set(runId, { status: "pending", trigger: { text } });
  const results = await orchestrate(runId);
  console.log(log.splice(0).join("\n"));
  console.log(`published: ${JSON.stringify(results.publish.published)}\n`);
}
