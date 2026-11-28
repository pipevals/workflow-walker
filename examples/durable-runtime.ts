// Shows what a durable engine does with the walker's steps, using a tiny
// runtime that caches step results by name, and a simulated crash.
//
//   bun examples/durable-runtime.ts
//
// Engines like Inngest (`step.run`) and Cloudflare Workflows (`step.do`) do
// the same thing for real: they record each step's result under its name and,
// when the function runs again after a crash or a deploy, return recorded
// results instead of running those steps a second time.

import {
  createWalker,
  type GraphSnapshot,
  type PersistenceAdapter,
  type StepRegistry,
  type WalkerRuntime,
} from "../src/index.js";

const graph: GraphSnapshot = {
  nodes: [
    { id: "fetch", type: "work", config: { label: "fetch" } },
    { id: "score", type: "work", config: { label: "score" } },
    { id: "report", type: "work", config: { label: "report" } },
  ],
  edges: [
    { id: "e1", sourceNodeId: "fetch", targetNodeId: "score" },
    { id: "e2", sourceNodeId: "score", targetNodeId: "report" },
  ],
};

const handlerRuns: string[] = [];
const steps: StepRegistry = {
  work: {
    handler: async (config) => {
      handlerRuns.push(String(config.label));
      return { done: config.label };
    },
  },
};

const persistence: PersistenceAdapter = {
  loadRunData: async () => ({ graphSnapshot: graph, triggerPayload: {} }),
  updateRunStatus: async () => {},
  recordStepRunning: async () => {},
  recordStepCompleted: async () => {},
  recordStepFailed: async () => {},
};

class ProcessCrashed extends Error {}

/**
 * Caches every finished step by name. With `crashAt`, the "process" dies when
 * it reaches that step: it and every later step throw, as if the machine went
 * away mid-run.
 */
function cachingRuntime(cache: Map<string, unknown>, crashAt?: string) {
  const ran: string[] = [];
  let crashed = false;
  const runtime: WalkerRuntime = {
    async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
      if (cache.has(name)) return cache.get(name) as T;
      if (crashed || name === crashAt) {
        crashed = true;
        throw new ProcessCrashed(`process died before "${name}"`);
      }
      const value = await fn();
      cache.set(name, value);
      ran.push(name);
      return value;
    },
  };
  return { runtime, ran };
}

// The engine's durable record of this run, shared by both executions.
const recorded = new Map<string, unknown>();

const crashAt = "node:score:handler";
console.log(`First execution, with the process dying at "${crashAt}":`);
const first = cachingRuntime(recorded, crashAt);
try {
  await createWalker({ persistence, steps, runtime: first.runtime })("run-1");
} catch (error) {
  if (!(error instanceof ProcessCrashed)) throw error;
}
console.log(`  steps that ran: ${first.ran.join(", ")}`);

console.log("\nSecond execution, replaying from the recorded steps:");
const second = cachingRuntime(recorded);
const results = await createWalker({
  persistence,
  steps,
  runtime: second.runtime,
})("run-1");
console.log(`  steps that ran: ${second.ran.join(", ")}`);
console.log(`  results: ${JSON.stringify(results)}`);

console.log(
  `\nEach handler ran once across both executions: ${handlerRuns.join(", ")}`,
);
if (handlerRuns.join() !== "fetch,score,report") {
  throw new Error(
    `expected each handler to run exactly once, got ${handlerRuns.join(", ")}`,
  );
}
