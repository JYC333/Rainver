import type { ServerConfig } from "../../../config.js";
import type { OperationExecutor } from "./executor.js";

interface OperationRuntimeBinding {
  readonly assemble: () => Promise<OperationExecutor>;
  executor?: Promise<OperationExecutor>;
}

const bindings = new WeakMap<ServerConfig, OperationRuntimeBinding>();

/** Bind one server composition. Domain and transport consumers only resolve it. */
export function bindOperationRuntime(config: ServerConfig, assemble: () => Promise<OperationExecutor>): void {
  if (!bindings.has(config)) bindings.set(config, { assemble });
}

/** Plugin composition changes the registered package set, independently of live enablement. */
export function invalidateOperationRuntime(config: ServerConfig): void {
  const binding = bindings.get(config);
  if (binding) delete binding.executor;
}

export function operationRuntime(config: ServerConfig): Promise<OperationExecutor> {
  const binding = bindings.get(config);
  if (!binding) throw new Error("Operation runtime is not composed for this server configuration");
  if (!binding.executor) {
    const assembled = binding.assemble();
    const current: Promise<OperationExecutor> = assembled.then(executor => binding.executor === current ? executor : operationRuntime(config));
    binding.executor = current;
  }
  return binding.executor;
}
