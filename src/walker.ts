import { loadGraph } from "./core/graph-loader.js";
import type { WalkerNode } from "./core/graph-loader.js";
import { topologicalSort } from "./core/topological-sort.js";
import { resolveInputs } from "./core/input-resolver.js";
import { BranchResolver } from "./core/branch-resolver.js";
import { directRuntime } from "./runtime.js";
import type { WalkerConfig, StepInput } from "./types.js";

/**
 * Creates a pipeline orchestration function.
 *
 * Durable step boundaries come from one of two places:
 * - With Vercel Workflow, `"use step"` on the consumer's PersistenceAdapter
 *   methods and StepRegistry handlers, and the default `directRuntime`. The
 *   returned function does not carry `"use workflow"`: wrap it in your own
 *   exported function with that directive.
 * - With an engine that has a runtime step API (Inngest, Cloudflare
 *   Workflows, …), a `runtime` whose `step(name, fn)` calls it.
 *
 * HookAdapter.executeSuspendable always runs outside a step, so it can wait
 * on the engine's hooks or events.
 *
 * @example
 * ```ts
 * const orchestrate = createWalker({ persistence, steps, hooks });
 *
 * export async function runPipeline(runId: string) {
 *   "use workflow";
 *   return orchestrate(runId);
 * }
 *
 * // In API route:
 * await start(runPipeline, [runId]);
 * ```
 */
export function createWalker(config: WalkerConfig) {
  const { persistence, steps, hooks } = config;
  const runtime = config.runtime ?? directRuntime;
  const step = <T>(name: string, fn: () => Promise<T>) =>
    runtime.step(name, fn);
  const branchingTypes = new Set(
    Object.entries(steps)
      .filter(([, entry]) => entry.branches)
      .map(([type]) => type),
  );

  return async function orchestrate(
    runId: string,
  ): Promise<Record<string, Record<string, unknown>>> {
    // Set once the walker has written (or attempted) a terminal run status,
    // so the catch-all below never overwrites it.
    let terminalStatusWritten = false;

    try {
      const { graphSnapshot, triggerPayload } = await step("run:load", () =>
        persistence.loadRunData(runId),
      );
      await step("run:status:running", () =>
        persistence.updateRunStatus(runId, "running"),
      );

      const graph = loadGraph(graphSnapshot);
      const levels = topologicalSort(graph);

      const results = new Map<string, Record<string, unknown>>();
      const completedNodes = new Set<string>();
      const branchResolver = new BranchResolver(branchingTypes);

      let failed = false;
      let firstError: unknown;

      for (const level of levels) {
        // Reachability only changes once a level settles, so one memo serves
        // every check in this level.
        const reachability = new Map<string, boolean>();
        const readyNodes = level.filter(
          (node) =>
            branchResolver.isNodeReady(
              node.id,
              graph,
              completedNodes,
              reachability,
            ) &&
            branchResolver.isNodeReachable(
              node.id,
              graph,
              completedNodes,
              reachability,
            ),
        );

        if (readyNodes.length === 0) continue;

        // An async callback turns synchronous throws (input resolution,
        // hook adapters) into rejections, so allSettled still awaits siblings.
        const settled = await Promise.allSettled(
          readyNodes.map(async (node: WalkerNode) => {
            const input = resolveInputs(node, graph, results, triggerPayload);

            if (hooks?.shouldSuspend(node)) {
              return executeSuspendable(runId, node, input);
            }

            return executeNode(runId, node.id, node.type, node.config, input);
          }),
        );

        for (let i = 0; i < readyNodes.length; i++) {
          const node = readyNodes[i];
          const result = settled[i];

          if (result.status === "fulfilled") {
            results.set(node.id, result.value);
            completedNodes.add(node.id);

            const branch = result.value?.branch;
            if (branchingTypes.has(node.type) && typeof branch === "string") {
              branchResolver.recordBranchResult(node.id, branch);
            }
          } else if (!failed) {
            failed = true;
            firstError = result.reason;
          }
        }

        if (failed) break;
      }

      terminalStatusWritten = true;
      if (failed) {
        await step("run:status:failed", () =>
          persistence.updateRunStatus(runId, "failed"),
        );
        throw firstError;
      }

      await step("run:status:completed", () =>
        persistence.updateRunStatus(runId, "completed"),
      );
      return Object.fromEntries(results);
    } catch (error) {
      if (!terminalStatusWritten) {
        try {
          await step("run:status:failed", () =>
            persistence.updateRunStatus(runId, "failed"),
          );
        } catch {
          // Keep the original error; the status write is best-effort here.
        }
      }
      throw error;
    }

    async function executeSuspendable(
      rId: string,
      node: WalkerNode,
      input: StepInput,
    ): Promise<Record<string, unknown>> {
      const start = Date.now();
      try {
        return await hooks!.executeSuspendable(rId, node, input);
      } catch (error) {
        const durationMs = Date.now() - start;
        await step(`node:${node.id}:failed`, () =>
          persistence.recordStepFailed(
            rId,
            node.id,
            { steps: input.steps, trigger: input.trigger },
            error,
            durationMs,
          ),
        );
        throw error;
      }
    }

    async function executeNode(
      rId: string,
      nodeId: string,
      nodeType: string,
      nodeConfig: Record<string, unknown>,
      input: StepInput,
    ): Promise<Record<string, unknown>> {
      await step(`node:${nodeId}:running`, () =>
        persistence.recordStepRunning(rId, nodeId),
      );
      const start = Date.now();
      const inputSnapshot = { steps: input.steps, trigger: input.trigger };

      try {
        const entry = steps[nodeType];
        if (!entry) {
          throw new Error(`Unknown step type "${nodeType}"`);
        }
        // Timed inside the step, so a replay records the original duration
        // rather than the time it took to read the cached result.
        const { output, durationMs } = await step(
          `node:${nodeId}:handler`,
          async () => {
            const handlerStart = Date.now();
            const output = await entry.handler(nodeConfig, input);
            return { output, durationMs: Date.now() - handlerStart };
          },
        );
        await step(`node:${nodeId}:completed`, () =>
          persistence.recordStepCompleted(
            rId,
            nodeId,
            inputSnapshot,
            output,
            durationMs,
          ),
        );
        return output;
      } catch (error) {
        const durationMs = Date.now() - start;
        await step(`node:${nodeId}:failed`, () =>
          persistence.recordStepFailed(
            rId,
            nodeId,
            inputSnapshot,
            error,
            durationMs,
          ),
        );
        throw error;
      }
    }
  };
}
