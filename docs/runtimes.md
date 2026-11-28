# Runtimes

The walker decides what runs when. A durable engine makes each piece of work
survive crashes, deploys and long waits. This guide shows how to run the walker
on each engine it has been designed for, and how to write a runtime for another
one.

- [How durability works](#how-durability-works)
- [Vercel Workflow](#vercel-workflow)
- [Inngest](#inngest)
- [Cloudflare Workflows](#cloudflare-workflows)
- [AWS Lambda durable functions](#aws-lambda-durable-functions)
- [In-process, without an engine](#in-process-without-an-engine)
- [Writing your own runtime](#writing-your-own-runtime)
- [Step names](#step-names)

## How durability works

Every persistence call and every step handler is one **durable step**. Engines
mark steps in one of two ways:

- **At compile time.** Vercel Workflow turns functions that start with
  `"use step"` into steps. You put the directive on your adapters and handlers
  and keep the default runtime.
- **At runtime.** Inngest, Cloudflare Workflows and Lambda durable functions
  wrap work in a call such as `step.run(name, fn)`. You pass a `runtime` whose
  `step(name, fn)` calls it.

Either way the engine records each finished step. When the run resumes after a
crash, a deploy or a wait, the engine runs your orchestration function again
from the top and returns recorded results instead of repeating finished
steps. The walker is safe to replay: it decides what to do next only from step
results (the loaded graph, handler outputs and branches), and it names steps
deterministically from the run and its node ids. See [Step names](#step-names).

Suspension, such as waiting for a human review, goes through a `HookAdapter`.
The walker calls `executeSuspendable` outside any step, so it can use the
engine's own way to wait for an external event.

## Vercel Workflow

[Vercel Workflow](https://workflow-sdk.dev) (`workflow` 4 or 5) marks steps with
directives, so you don't pass a `runtime`. This is how
[pipevals](https://github.com/pipevals/pipevals) runs it; its
[persistence adapter](https://github.com/pipevals/pipevals/blob/main/lib/pipeline/persistence-adapter.ts),
[hook adapter](https://github.com/pipevals/pipevals/blob/main/lib/pipeline/hook-adapter.ts)
and [workflow](https://github.com/pipevals/pipevals/blob/main/lib/pipeline/walker/workflow.ts)
are a complete reference.

**1. Put `"use step"` on every adapter method and handler.** Database drivers
and other Node.js-only code then stay in the step bundle.

```ts
// lib/persistence.ts
import type { PersistenceAdapter } from "@pipevals/workflow-walker";

export const persistence: PersistenceAdapter = {
  async loadRunData(runId) {
    "use step";
    const run = await db.runs.find(runId);
    return { graphSnapshot: run.graph, triggerPayload: run.payload ?? {} };
  },
  async updateRunStatus(runId, status) {
    "use step";
    await db.runs.update(runId, { status });
  },
  async recordStepRunning(runId, nodeId) {
    "use step";
    await db.stepResults.upsert(runId, nodeId, { status: "running" });
  },
  async recordStepCompleted(runId, nodeId, input, output, durationMs) {
    "use step";
    await db.stepResults.update(runId, nodeId, {
      status: "completed",
      input,
      output,
      durationMs,
    });
  },
  async recordStepFailed(runId, nodeId, input, error, durationMs) {
    "use step";
    await db.stepResults.update(runId, nodeId, {
      status: "failed",
      input,
      error: String(error),
      durationMs,
    });
  },
};

// lib/steps.ts
import type { StepInput, StepRegistry } from "@pipevals/workflow-walker";

async function generate(config: Record<string, unknown>, input: StepInput) {
  "use step";
  return { text: await callModel(String(config.prompt), input.trigger) };
}

export const steps: StepRegistry = { generate: { handler: generate } };
```

**2. Wrap the walker in your own exported `"use workflow"` function.** The
compiler only registers statically exported functions, and the function
`createWalker` returns is not one.

```ts
// lib/workflow.ts
import { createWalker } from "@pipevals/workflow-walker";
import { persistence } from "./persistence";
import { steps } from "./steps";
import { hooks } from "./hooks";

const orchestrate = createWalker({ persistence, steps, hooks });

export async function runPipeline(runId: string) {
  "use workflow";
  return orchestrate(runId);
}
```

**3. Start runs from a route**, and keep the workflow run id to inspect or cancel
the run later.

```ts
// app/api/runs/route.ts
import { start } from "workflow/api";
import { runPipeline } from "@/lib/workflow";

export async function POST(request: Request) {
  const runId = await createRunRecord(await request.json());
  const workflowRun = await start(runPipeline, [runId]);
  await saveWorkflowRunId(runId, workflowRun.runId);
  return Response.json({ runId }, { status: 202 });
}
```

To cancel, call `getRun(workflowRunId).cancel()` from `workflow/api` and write
the cancelled status yourself. Cancellation is a run-level event: it never
throws into the workflow, so the walker never overwrites that status.

**4. Suspend on hooks** for steps that wait for people. `executeSuspendable`
runs at the workflow level, so it can create hooks and await them; put its
database work in `"use step"` functions.

```ts
// lib/hooks.ts
import { defineHook } from "workflow";
import type { HookAdapter } from "@pipevals/workflow-walker";

export const reviewHook = defineHook<{ score: number }>();

export const hooks: HookAdapter = {
  shouldSuspend: (node) => node.type === "review",
  async executeSuspendable(runId, node, input) {
    await createReviewTask(runId, node.id, input); // "use step"
    // Deterministic, so a replay finds the same hook.
    const review = await reviewHook.create({
      token: `review:${runId}:${node.id}`,
    });
    await recordReviewCompleted(runId, node.id, review); // "use step"
    return { score: review.score };
  },
};

// app/api/reviews/route.ts: resume the run with the reviewer's answer.
import { resumeHook } from "workflow/api";

export async function POST(request: Request) {
  const { runId, nodeId, score } = await request.json();
  await resumeHook(`review:${runId}:${nodeId}`, { score });
  return new Response(null, { status: 204 });
}
```

## Inngest

[Inngest](https://www.inngest.com) wraps steps in `step.run(id, fn)`. Write the
adapters and handlers as plain async functions, without directives, and pass a
runtime that forwards to `step.run`. Build the walker inside the function
handler, where `step` is available.

```ts
import { createWalker, type HookAdapter } from "@pipevals/workflow-walker";
import { inngest } from "./client";
import { persistence } from "./persistence"; // plain async methods
import { steps } from "./steps";

export const runPipeline = inngest.createFunction(
  { id: "run-pipeline", triggers: { event: "pipeline/run.requested" } },
  async ({ event, step }) => {
    const hooks: HookAdapter = {
      shouldSuspend: (node) => node.type === "review",
      async executeSuspendable(runId, node, input) {
        await step.run(`node:${node.id}:create-task`, () =>
          createReviewTask(runId, node.id, input),
        );
        const review = await step.waitForEvent(`node:${node.id}:review`, {
          event: "pipeline/review.submitted",
          timeout: "7d",
          if: `event.data.runId == async.data.runId && async.data.nodeId == '${node.id}'`,
        });
        if (!review) throw new Error(`Review for node ${node.id} timed out`);
        return { score: review.data.score };
      },
    };

    const orchestrate = createWalker({
      persistence,
      steps,
      hooks,
      runtime: {
        step: (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      },
    });
    return orchestrate(event.data.runId);
  },
);

// Start a run:   await inngest.send({ name: "pipeline/run.requested", data: { runId } });
// Submit review: await inngest.send({ name: "pipeline/review.submitted", data: { runId, nodeId, score } });
```

The cast is there because `step.run` types its result as the JSON-serialised
value. The walker only passes JSON-compatible values through steps.

The Inngest, Cloudflare Workflows and AWS snippets in this guide type-check
against `inngest` 4.27, `@cloudflare/workers-types` and
`@aws/durable-execution-sdk-js` 3.2.

## Cloudflare Workflows

[Cloudflare Workflows](https://developers.cloudflare.com/workflows/) wraps steps
in `step.do(name, fn)` and uses the name as the cache key. Build the walker in
the workflow's `run` method.

```ts
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { createWalker, type HookAdapter } from "@pipevals/workflow-walker";

type Params = { runId: string };
type Review = { score: number };

export class RunPipeline extends WorkflowEntrypoint<Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    // Inside the hook object below, `this` is the object, not the workflow.
    const env = this.env;
    const hooks: HookAdapter = {
      shouldSuspend: (node) => node.type === "review",
      async executeSuspendable(runId, node, input) {
        await step.do(`node:${node.id}:create-task`, () =>
          createReviewTask(env, runId, node.id, input),
        );
        const review = await step.waitForEvent<Review>(
          `node:${node.id}:review`,
          {
            type: `review-${node.id}`,
            timeout: "7 days",
          },
        );
        return { score: review.payload.score };
      },
    };

    const orchestrate = createWalker({
      persistence: createPersistence(env),
      steps,
      hooks,
      runtime: {
        // step.do requires a Serializable result; the walker's are JSON.
        step: (name, fn) => step.do(name, fn as () => Promise<never>),
      },
    });
    return orchestrate(event.payload.runId);
  }
}

// Start a run, using the run id as the instance id:
//   await env.RUN_PIPELINE.create({ id: runId, params: { runId } });
// Submit a review:
//   const instance = await env.RUN_PIPELINE.get(runId);
//   await instance.sendEvent({ type: `review-${nodeId}`, payload: { score } });
```

## AWS Lambda durable functions

[Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)
(`@aws/durable-execution-sdk-js`) checkpoint each `context.step(name, fn)` and
replay the handler when it resumes. Pass a runtime that forwards to
`context.step`, and suspend with `context.waitForCallback`, whose submitter
receives a callback id for whoever completes the review.

```ts
import {
  withDurableExecution,
  type DurableContext,
} from "@aws/durable-execution-sdk-js";
import { createWalker, type HookAdapter } from "@pipevals/workflow-walker";

export const handler = withDurableExecution(
  async (event: { runId: string }, context: DurableContext) => {
    const hooks: HookAdapter = {
      shouldSuspend: (node) => node.type === "review",
      async executeSuspendable(runId, node, input) {
        const review = await context.waitForCallback(
          `node:${node.id}:review`,
          // Store the callback id with the review task; the reviewer's API
          // completes it with SendDurableExecutionCallbackSuccess.
          async (callbackId) =>
            createReviewTask(runId, node.id, input, callbackId),
          { timeout: { hours: 168 } },
        );
        return { review };
      },
    };

    const orchestrate = createWalker({
      persistence,
      steps,
      hooks,
      runtime: {
        step: (name, fn) => context.step(name, fn) as ReturnType<typeof fn>,
      },
    });
    return orchestrate(event.runId);
  },
);
```

To test locally or in CI without an AWS account, [AWS Emulator](https://github.com/aws/aws-emulator)
emulates Lambda durable executions. Check its `issues/things-that-do-not-work/`
directory first: when this guide was written, `wait_for_callback` was listed
there, so suspension could not be exercised in the emulator yet.

AWS Step Functions, AWS's other orchestrator, runs state machines defined in
Amazon States Language rather than your own code, so the walker does not run on
it. You would compile the graph into a state machine instead.

## In-process, without an engine

With no `runtime` and no directives, the walker runs a graph as plain async
code. That is useful in tests, scripts and queues where a run can simply be
retried from the start, but it is not durable: a crash loses the run's
progress, and a suspended node holds a promise in memory.
[`examples/in-process.ts`](../examples/in-process.ts) is a complete example.

## Writing your own runtime

A runtime is one method:

```ts
interface WalkerRuntime {
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
}
```

To make the walker durable, `step` must:

- **Record** the value `fn` resolves to under `name`, durably, before
  resolving with it.
- **Replay**: when a later execution of the same run asks for a `name` that is
  already recorded, resolve with the recorded value without calling `fn`.
- **Fail like the engine**: if `fn` throws, retry or rethrow according to your
  engine's policy. Once it rethrows, the walker records the failure through
  `node:<id>:failed` and ends the run as `failed`.

Recorded values are always JSON-compatible: the run data, `undefined` for
writes, step outputs, and `{ output, durationMs }` for handlers. Handlers may be
retried by engines that retry steps, so make them idempotent where it matters.

[`examples/durable-runtime.ts`](../examples/durable-runtime.ts) implements this
contract with an in-memory cache, crashes a run part-way and replays it. Running
your runtime against the same scenario is a good first test.

## Step names

For a run, the walker asks for these names, always in the same order for the
same step results:

| Name                      | Wraps                                                          |
| ------------------------- | -------------------------------------------------------------- |
| `run:load`                | `persistence.loadRunData`                                      |
| `run:status:running`      | `persistence.updateRunStatus(runId, "running")`                |
| `node:<nodeId>:running`   | `persistence.recordStepRunning`                                |
| `node:<nodeId>:handler`   | the node's step handler (resolves to `{ output, durationMs }`) |
| `node:<nodeId>:completed` | `persistence.recordStepCompleted`                              |
| `node:<nodeId>:failed`    | `persistence.recordStepFailed`                                 |
| `run:status:completed`    | `persistence.updateRunStatus(runId, "completed")`              |
| `run:status:failed`       | `persistence.updateRunStatus(runId, "failed")`                 |

Nodes in the same level run in parallel, so their steps are requested
concurrently. Suspendable nodes get no `running`, `handler` or `completed`
steps from the walker; their adapter records their state.
