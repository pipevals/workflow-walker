import type { WalkerRuntime } from "./types.js";

/**
 * Runs every step directly, with no caching. The default: right for Vercel
 * Workflow, where `"use step"` directives on your adapters and handlers already
 * mark the durable boundaries, and for running a graph in-process.
 */
export const directRuntime: WalkerRuntime = {
  step: (_name, fn) => fn(),
};
