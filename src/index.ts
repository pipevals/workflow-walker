// Factory
export { createWalker } from "./walker.js";

// Durable runtime
export { directRuntime } from "./runtime.js";

// Adapter interfaces
export type { PersistenceAdapter, HookAdapter } from "./adapters.js";

// Types
export type {
  StepInput,
  StepOutput,
  StepHandler,
  StepRegistry,
  GraphSnapshot,
  WalkerConfig,
  WalkerRuntime,
} from "./types.js";

// Core graph utilities
export { loadGraph } from "./core/graph-loader.js";
export type {
  WalkerNode,
  WalkerEdge,
  PipelineGraph,
} from "./core/graph-loader.js";
export { topologicalSort } from "./core/topological-sort.js";
export { BranchResolver } from "./core/branch-resolver.js";
export { resolveInputs } from "./core/input-resolver.js";

// Dot-path utilities
export {
  resolveDotPath,
  resolveTemplate,
  DotPathError,
} from "./core/dot-path.js";
