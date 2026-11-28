# Examples

Each example runs with Bun from the repository root, and CI runs them all
(`bun run examples`), so they stay in step with the code.

| Example                                      | What it shows                                                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`in-process.ts`](./in-process.ts)           | A small graph with a branch and a join, run in-process with no durable engine. Shows input keys (node id and slug), data edges into gated branch nodes, and the persistence calls a run makes. |
| [`durable-runtime.ts`](./durable-runtime.ts) | The `runtime` contract: a runtime that caches steps by name, a simulated crash, and a replay that resumes without re-running finished steps.                                                   |

```sh
bun examples/in-process.ts
bun examples/durable-runtime.ts
```

For Vercel Workflow, Inngest and Cloudflare Workflows, see
[`docs/runtimes.md`](../docs/runtimes.md). Those need an engine to run, so they
are documented there rather than shipped as scripts.
