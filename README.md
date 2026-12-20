# @pipevals/workflow-walker

A durable DAG walker. It runs a graph of steps level by level, in parallel
within a level, follows conditional branches, and can suspend on hooks (for
example, to wait for a human review). You bring the persistence, the step
handlers and a durable engine; the walker brings the orchestration.

It runs on [Vercel Workflow](https://workflow-sdk.dev),
[Inngest](https://www.inngest.com),
[Cloudflare Workflows](https://developers.cloudflare.com/workflows/) and
[AWS Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html),
or in-process with no engine at all. See [Runtimes](#runtimes).

It was extracted from [pipevals](https://github.com/pipevals/pipevals), where it
runs LLM evaluation pipelines.

## Install

```sh
bun add @pipevals/workflow-walker
# or: npm install @pipevals/workflow-walker
```

The package has no dependency on a durable engine; your app brings its own
(for Vercel Workflow, `workflow` 4 or 5).

## Quick start

This is the Vercel Workflow setup; for other engines see
[docs/runtimes.md](./docs/runtimes.md).

```ts
import {
  createWalker,
  type PersistenceAdapter,
  type StepInput,
  type StepRegistry,
} from "@pipevals/workflow-walker";

const persistence: PersistenceAdapter = {
  async loadRunData(runId) {
    "use step";
    // Return { graphSnapshot, triggerPayload } for the run.
  },
  async updateRunStatus(runId, status) {
    "use step";
  },
  async recordStepRunning(runId, nodeId) {
    "use step";
  },
  async recordStepCompleted(runId, nodeId, input, output, durationMs) {
    "use step";
  },
  async recordStepFailed(runId, nodeId, input, error, durationMs) {
    "use step";
  },
};

async function shout(config: Record<string, unknown>, input: StepInput) {
  "use step";
  return { text: String(input.trigger.text).toUpperCase() };
}

async function isLong(config: Record<string, unknown>, input: StepInput) {
  "use step";
  return { branch: String(input.trigger.text).length > 20 ? "long" : "short" };
}

const steps: StepRegistry = {
  shout: { handler: shout },
  isLong: { handler: isLong, branches: true },
};

const orchestrate = createWalker({ persistence, steps });

// The "use workflow" function must be a static export in your own code.
export async function runPipeline(runId: string) {
  "use workflow";
  return orchestrate(runId);
}

// In an API route:
// await start(runPipeline, [runId]);
```

## How a run works

1. `loadRunData(runId)` returns the run's **graph snapshot** (nodes with `id`,
   `type`, optional `slug` and `config`; edges with `sourceNodeId`,
   `targetNodeId` and an optional `sourceHandle`) and its trigger payload. The
   run is marked `running`.
2. The graph is sorted into topological **levels**. The ready nodes of a level
   run in parallel; the next level starts once the whole level has settled.
3. Each node's **input** is `{ steps, trigger }`: `steps` holds the outputs of
   its direct predecessors, keyed by node id and also by slug, and `trigger` is
   the run's trigger payload.
4. The node runs through its registry handler, wrapped in `recordStepRunning`
   and `recordStepCompleted` or `recordStepFailed`.
5. When every reachable node is done, the run is marked `completed` and
   `orchestrate` returns the outputs keyed by node id.

### Branching

A step type registered with `branches: true` is a branching type. When its
output has a string `branch`, only its outgoing edges whose `sourceHandle`
matches are active; when it has none, all of them stay active.

A node with an incoming edge from a branching node is **gated** by those
edges: it runs only if at least one of them is active. Its other incoming
edges only carry data and ordering, so a branch node can read upstream outputs
without running off an untaken branch. A node fed by several handles runs when
any of them is active, and a node that joins two branches through
intermediate nodes waits only for the active path.

### Suspension

Pass a `HookAdapter` to suspend on some nodes. For each ready node,
`shouldSuspend(node)` decides whether the walker calls
`executeSuspendable(runId, node, input)` instead of the step registry. That
function runs at the workflow level, so it can create hooks and `await` them,
and it records its own step state. pipevals uses this for human review: it
creates the review tasks in a step, creates one hook per reviewer, awaits them,
then aggregates the scores in a step.

### Failures

When a node fails, the rest of its level still settles, later levels do not
start, the run is marked `failed`, and `orchestrate` rethrows the first error
in level order. Errors outside a node, such as a snapshot that fails to load or
references a missing node, or an adapter that throws, also mark the run
`failed` (best-effort), so a run never stays `running`. A failed suspendable
node is recorded with `recordStepFailed`.

Workflow cancellation is a run-level event and never throws into the
workflow, so a cancelled run keeps the status your cancel path wrote.

## Runtimes

Every persistence call and step handler is a durable step. On Vercel Workflow,
the `"use step"` directives on your adapters and handlers mark them, and you
keep the default runtime. On an engine that marks steps with a call, pass a
`runtime` that forwards to it:

```ts
// Inngest
createWalker({
  persistence,
  steps,
  runtime: { step: (name, fn) => step.run(name, fn) as ReturnType<typeof fn> },
});

// Cloudflare Workflows
createWalker({
  persistence,
  steps,
  runtime: { step: (name, fn) => step.do(name, fn as () => Promise<never>) },
});

// AWS Lambda durable functions
createWalker({
  persistence,
  steps,
  runtime: {
    step: (name, fn) => context.step(name, fn) as ReturnType<typeof fn>,
  },
});
```

Step names are deterministic (`run:load`, `node:<nodeId>:handler`, …), so an
engine that caches steps by name can replay a run after a crash and resume
from the first unfinished step.

- [docs/runtimes.md](./docs/runtimes.md) is the full guide for each engine,
  including suspension (hooks, events and callbacks), starting and cancelling
  runs, and how to write a runtime for another engine.
- [examples/](./examples) has runnable examples: an in-process run, and a
  caching runtime that crashes part-way and resumes.

## Constraints on Vercel Workflow

### `"use workflow"` must be in your source

The Workflow compiler only registers statically exported functions. A
function returned from a factory such as `createWalker` is not one, so wrap
it in your own exported `"use workflow"` function, as in the quick start.

### `"use step"` goes on your adapters and handlers

The workflow builder splits code into workflow and step bundles, and
Node.js-only modules (database drivers, SDKs) must sit behind a `"use step"`
boundary. The package has no directives of its own: put `"use step"` on every
`PersistenceAdapter` method and every step handler. `executeSuspendable` runs
at the workflow level, so only the database work inside it goes in steps.

## API

- `createWalker({ persistence, steps, hooks?, runtime? })` returns
  `orchestrate(runId)`.
- `directRuntime`, the default runtime, runs every step directly.
- Types: `PersistenceAdapter`, `HookAdapter`, `StepRegistry`, `StepHandler`,
  `StepInput`, `StepOutput`, `GraphSnapshot`, `WalkerConfig`, `WalkerRuntime`,
  `WalkerNode`, `WalkerEdge`, `PipelineGraph`.
- Graph utilities: `loadGraph`, `topologicalSort`, `BranchResolver`,
  `resolveInputs`.
- Dot-path utilities: `resolveDotPath`, `resolveTemplate`, `DotPathError`.

## Development

```sh
bun install
bun run check      # type check, format check, oxlint, tests
bun run format     # format the code and docs with bun fmt
bun run examples
bun run build      # dist/
```

`mise.toml` pins the Bun and Node versions CI uses (`packageManager` names the
same Bun), and `bunfig.toml` makes `bun add` write exact versions and holds
new versions back for seven days.

## License

[MIT](./LICENSE)
