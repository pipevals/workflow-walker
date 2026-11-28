import { describe, expect, test } from "bun:test";
import { createWalker } from "../walker.js";
import { directRuntime } from "../runtime.js";
import type { HookAdapter, PersistenceAdapter } from "../adapters.js";
import type {
  GraphSnapshot,
  StepInput,
  StepOutput,
  StepRegistry,
  WalkerRuntime,
} from "../types.js";

const RUN_ID = "run-1";

/** Builds a snapshot. Edges are "a->b", or "a:handle->b" from a branching node. */
function snapshot(
  nodes: Array<string | { id: string; type: string }>,
  edges: string[] = [],
): GraphSnapshot {
  return {
    nodes: nodes.map((n) => {
      const { id, type } = typeof n === "string" ? { id: n, type: "work" } : n;
      return { id, type, config: { name: id } };
    }),
    edges: edges.map((spec, i) => {
      const [, sourceNodeId, sourceHandle, targetNodeId] =
        /^(\w+)(?::(\w+))?->(\w+)$/.exec(spec)!;
      return {
        id: `e${i}`,
        sourceNodeId,
        sourceHandle: sourceHandle ?? null,
        targetNodeId,
      };
    }),
  };
}

type Call = [string, ...unknown[]];

/** In-memory persistence and step handlers that record what actually ran. */
function fixture(
  graph: GraphSnapshot,
  behaviours: Record<string, (input: StepInput) => Promise<StepOutput>> = {},
) {
  const calls: Call[] = [];
  const ran: string[] = [];
  const persistence: PersistenceAdapter = {
    async loadRunData(runId) {
      calls.push(["loadRunData", runId]);
      return { graphSnapshot: graph, triggerPayload: { q: 1 } };
    },
    async updateRunStatus(runId, status) {
      calls.push(["updateRunStatus", status]);
    },
    async recordStepRunning(runId, nodeId) {
      calls.push(["recordStepRunning", nodeId]);
    },
    async recordStepCompleted(runId, nodeId, input, output, durationMs) {
      calls.push(["recordStepCompleted", nodeId, durationMs]);
    },
    async recordStepFailed(runId, nodeId, input, error, durationMs) {
      calls.push(["recordStepFailed", nodeId]);
    },
  };
  const handler = async (config: Record<string, unknown>, input: StepInput) => {
    const id = config.name as string;
    ran.push(id);
    return behaviours[id] ? behaviours[id](input) : { value: `${id}-out` };
  };
  const steps: StepRegistry = {
    work: { handler },
    cond: { handler, branches: true },
  };
  return { calls, ran, persistence, steps };
}

/** Records every step name, then runs the step. */
function recordingRuntime() {
  const names: string[] = [];
  const runtime: WalkerRuntime = {
    step: (name, fn) => {
      names.push(name);
      return fn();
    },
  };
  return { names, runtime };
}

class Crash extends Error {}

/**
 * Behaves like a durable engine: completed steps are cached by name and
 * returned on later executions without running them. `crashBefore` simulates
 * the process dying when that step is reached: it and every later step throw.
 */
function cachingRuntime(
  cache = new Map<string, unknown>(),
  crashBefore?: string,
) {
  const executed: string[] = [];
  let dead = false;
  const runtime: WalkerRuntime = {
    async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
      if (cache.has(name)) return cache.get(name) as T;
      if (dead || name === crashBefore) {
        dead = true;
        throw new Crash(`crashed before ${name}`);
      }
      executed.push(name);
      const value = await fn();
      cache.set(name, value);
      return value;
    },
  };
  return { cache, executed, runtime };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("WalkerRuntime", () => {
  test("every persistence call and handler runs through runtime.step with deterministic names", async () => {
    const f = fixture(snapshot(["A", "B"], ["A->B"]));
    const { names, runtime } = recordingRuntime();

    await createWalker({ ...f, runtime })(RUN_ID);

    expect(names).toEqual([
      "run:load",
      "run:status:running",
      "node:A:running",
      "node:A:handler",
      "node:A:completed",
      "node:B:running",
      "node:B:handler",
      "node:B:completed",
      "run:status:completed",
    ]);
    // One step per persistence call or handler, and nothing ran outside a step.
    expect(names).toHaveLength(f.calls.length + f.ran.length);
  });

  test("the default runtime runs steps directly", async () => {
    const f = fixture(snapshot(["A"]));

    await expect(
      createWalker({ ...f, runtime: directRuntime })(RUN_ID),
    ).resolves.toEqual({ A: { value: "A-out" } });
    await expect(createWalker(f)(RUN_ID)).resolves.toEqual({
      A: { value: "A-out" },
    });
  });

  test("names are unique and repeat in the same order on every execution", async () => {
    //  A ──→ ◇ c ──true──→ X ─┐
    //   └──→ B     └─false─→ Y ─┴→ Z
    const graph = snapshot(
      ["A", "B", { id: "c", type: "cond" }, "X", "Y", "Z"],
      ["A->B", "A->c", "c:true->X", "c:false->Y", "X->Z", "Y->Z", "B->Z"],
    );
    const behaviours = { c: async () => ({ branch: "true" }) };
    const first = recordingRuntime();
    const second = recordingRuntime();

    await createWalker({
      ...fixture(graph, behaviours),
      runtime: first.runtime,
    })(RUN_ID);
    await createWalker({
      ...fixture(graph, behaviours),
      runtime: second.runtime,
    })(RUN_ID);

    expect(new Set(first.names).size).toBe(first.names.length);
    expect(second.names).toEqual(first.names);
    expect(first.names).not.toContain("node:Y:handler");
  });

  test("a replay against cached steps does no work and returns the same results", async () => {
    const f = fixture(snapshot(["A", "B", "C"], ["A->B", "A->C"]));
    const { cache, runtime } = cachingRuntime();
    const orchestrate = createWalker({ ...f, runtime });

    const first = await orchestrate(RUN_ID);
    const callsAfterFirst = f.calls.length;
    const ranAfterFirst = f.ran.length;
    const replay = await orchestrate(RUN_ID);

    expect(replay).toEqual(first);
    expect(f.calls).toHaveLength(callsAfterFirst);
    expect(f.ran).toHaveLength(ranAfterFirst);
    expect(cache.size).toBe(callsAfterFirst + ranAfterFirst);
  });

  test("resumes after a crash from the first step it has not recorded", async () => {
    const graph = snapshot(["A", "B", "C"], ["A->B", "B->C"]);
    const f = fixture(graph);
    const crashed = cachingRuntime(new Map(), "node:B:handler");

    await expect(
      createWalker({ ...f, runtime: crashed.runtime })(RUN_ID),
    ).rejects.toBeInstanceOf(Crash);
    expect(f.ran).toEqual(["A"]);
    expect(crashed.cache.has("run:status:failed")).toBe(false);

    const resumed = cachingRuntime(crashed.cache);
    const results = await createWalker({ ...f, runtime: resumed.runtime })(
      RUN_ID,
    );

    expect(results).toEqual({
      A: { value: "A-out" },
      B: { value: "B-out" },
      C: { value: "C-out" },
    });
    expect(f.ran).toEqual(["A", "B", "C"]);
    expect(resumed.executed[0]).toBe("node:B:handler");
    // Each persistence write happened exactly once across both executions.
    expect(f.calls.filter(([m]) => m === "recordStepRunning")).toEqual([
      ["recordStepRunning", "A"],
      ["recordStepRunning", "B"],
      ["recordStepRunning", "C"],
    ]);
    expect(f.calls.filter(([m]) => m === "updateRunStatus")).toEqual([
      ["updateRunStatus", "running"],
      ["updateRunStatus", "completed"],
    ]);
  });

  test("a resumed run records the duration measured when the handler ran", async () => {
    const f = fixture(snapshot(["A"]), {
      A: async () => {
        await sleep(30);
        return { value: "slow" };
      },
    });
    const crashed = cachingRuntime(new Map(), "node:A:completed");

    await expect(
      createWalker({ ...f, runtime: crashed.runtime })(RUN_ID),
    ).rejects.toBeInstanceOf(Crash);
    await createWalker({
      ...f,
      runtime: cachingRuntime(crashed.cache).runtime,
    })(RUN_ID);

    const [, , durationMs] = f.calls.find(
      ([m]) => m === "recordStepCompleted",
    )!;
    expect(durationMs as number).toBeGreaterThanOrEqual(25);
  });

  test("the steps of one level are requested concurrently", async () => {
    const f = fixture(snapshot(["A", "B", "C"], ["A->B", "A->C"]));
    const pending: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runtime: WalkerRuntime = {
      async step(name, fn) {
        if (name === "node:B:handler" || name === "node:C:handler") {
          pending.push(name);
          if (pending.length === 2) release();
          await gate;
        }
        return fn();
      },
    };

    await createWalker({ ...f, runtime })(RUN_ID);

    expect(pending.sort()).toEqual(["node:B:handler", "node:C:handler"]);
  });

  test("a failing handler is recorded through node:<id>:failed and run:status:failed", async () => {
    const boom = new Error("boom");
    const f = fixture(snapshot(["A"]), {
      A: async () => {
        throw boom;
      },
    });
    const { names, runtime } = recordingRuntime();

    await expect(createWalker({ ...f, runtime })(RUN_ID)).rejects.toBe(boom);

    expect(names).toEqual([
      "run:load",
      "run:status:running",
      "node:A:running",
      "node:A:handler",
      "node:A:failed",
      "run:status:failed",
    ]);
  });

  test("suspendable nodes run outside a step, and their failures are recorded in one", async () => {
    const f = fixture(snapshot(["A", { id: "R", type: "review" }], ["A->R"]));
    const aborted = new Error("review aborted");
    let suspendedInsideStep = false;
    let inStep = 0;
    const hooks: HookAdapter = {
      shouldSuspend: (node) => node.type === "review",
      async executeSuspendable() {
        suspendedInsideStep = inStep > 0;
        throw aborted;
      },
    };
    const names: string[] = [];
    const runtime: WalkerRuntime = {
      async step(name, fn) {
        names.push(name);
        inStep++;
        try {
          return await fn();
        } finally {
          inStep--;
        }
      },
    };

    await expect(createWalker({ ...f, hooks, runtime })(RUN_ID)).rejects.toBe(
      aborted,
    );

    expect(suspendedInsideStep).toBe(false);
    expect(names.filter((n) => n.startsWith("node:R:"))).toEqual([
      "node:R:failed",
    ]);
  });
});
