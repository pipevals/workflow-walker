import type { PersistenceAdapter, HookAdapter } from "./adapters.js";

// --- Execution types ---

export interface StepInput {
  steps: Record<string, Record<string, unknown>>;
  trigger: Record<string, unknown>;
}

export type StepOutput = Record<string, unknown>;

export type StepHandler = (
  config: Record<string, unknown>,
  input: StepInput,
) => Promise<StepOutput>;

// --- Registry ---

export type StepRegistry = Record<
  string,
  { handler: StepHandler; branches?: true }
>;

// --- Graph snapshot (consumer → walker contract) ---

export interface GraphSnapshot {
  nodes: Array<{
    id: string;
    type: string;
    label?: string | null;
    slug?: string | null;
    config: Record<string, unknown>;
  }>;
  edges: Array<{
    id: string;
    sourceNodeId: string;
    sourceHandle?: string | null;
    targetNodeId: string;
    targetHandle?: string | null;
  }>;
}

// --- Durable runtime ---

/**
 * Where the walker's durable steps run. Every persistence call and step handler
 * goes through `step(name, fn)`.
 *
 * Names are deterministic: for the same run they come in the same order on
 * every execution, so an engine that caches steps by name (Inngest's
 * `step.run`, Cloudflare Workflows' `step.do`) can replay `orchestrate` after a
 * crash and resume from the first step it has not recorded. The names are
 * `run:load`, `run:status:<status>` and `node:<nodeId>:<phase>`, where phase is
 * `running`, `handler`, `completed` or `failed`.
 */
export interface WalkerRuntime {
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

// --- Walker configuration ---

export interface WalkerConfig {
  persistence: PersistenceAdapter;
  steps: StepRegistry;
  hooks?: HookAdapter;
  /** Defaults to `directRuntime`, which runs every step directly. */
  runtime?: WalkerRuntime;
}
