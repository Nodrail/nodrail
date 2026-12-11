// Each evidence a rule file's `contracts` entry declares, and the local
// producer a `sources` entry (engine level 5) pins it to: the id its
// runtime-observed producers carry.
import type { Compiling } from "./compile-runs.ts";
import type { EvidenceContract } from "./policies.ts";
import type { CompiledContracts } from "./shapes/compile.ts";

/** Each declared evidence, pinned by its contract digest, with its producers. */
export function evidenceContracts(
  contracts: CompiledContracts,
  declared: Record<string, unknown> | undefined,
): Record<string, EvidenceContract> {
  const found: Record<string, EvidenceContract> = {};
  for (const binding of contracts.bindings) {
    if (!binding.name.startsWith("evidence:") || !binding.shape) continue;
    const compiled = contracts.shapes[binding.shape];
    const name = binding.name.slice("evidence:".length);
    const raw = declared?.[name] as
      | {
          producers?: { class: string; verifier?: string }[];
          subject?: string;
        }
      | undefined;
    if (!compiled || !raw?.producers) continue;
    found[name] = {
      name: binding.name,
      contract: compiled.contract,
      shape: compiled.shape,
      producers: raw.producers.map((producer) => ({
        class: producer.class as "runtime-observed" | "externally-verified",
        verifier: producer.verifier ?? null,
      })),
      subject:
        raw.subject === "revision" || raw.subject?.startsWith("key.")
          ? (raw.subject as EvidenceContract["subject"])
          : "none",
    };
  }
  return found;
}

/**
 * Each evidence a `sources` entry pins, with its runtime-observed producers
 * pinned to that one local producer. A pin on an evidence that isn't
 * declared, or has no runtime-observed producer, is refused: it would pin
 * nothing.
 */
export function pinSources(
  compiling: Compiling,
  evidence: Record<string, EvidenceContract>,
): Record<string, EvidenceContract> {
  for (const [name, { id, ...place }] of compiling.state.sources ?? []) {
    const contract = Object.hasOwn(evidence, name) ? evidence[name] : undefined;
    if (!contract?.producers.some((p) => p.class === "runtime-observed")) {
      compiling.collector.error(
        place,
        contract
          ? `sources pins evidence ${name} to ${id}, but ${name} has no runtime-observed producer.`
          : `sources pins evidence ${name} to ${id}, but no contracts entry declares evidence ${name}.`,
      );
      continue;
    }
    evidence[name] = {
      ...contract,
      producers: contract.producers.map((producer) =>
        producer.class === "runtime-observed" ? { ...producer, id } : producer,
      ),
    };
  }
  return evidence;
}
