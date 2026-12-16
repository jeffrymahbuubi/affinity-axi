// Strict flag parser (AXI principle 6): unknown flags fail loudly with the
// valid flag set inline so an agent can self-correct in one turn.
// positiveFlag is the one positive-number parser for string flags, so every command
// accepts the same input form (digits with an optional fraction; no sign, exponent, hex).

import type { CommandSpec } from "./spec.js";
import { UsageError } from "../output/errors.js";

export interface Parsed {
  positionals: string[];
  flags: Record<string, string | boolean>;
  help: boolean;
}

export function validFlagsHint(spec: CommandSpec): string {
  const names = spec.flags.map((f) => `--${f.name}`);
  names.push("--help");
  const scope = spec.name ? ` for '${spec.name}'` : "";
  return `valid flags${scope}: ${names.join(", ")}`;
}

function forScope(spec: CommandSpec): string {
  return spec.name ? ` for '${spec.name}'` : "";
}

export function parseArgs(argv: string[], spec: CommandSpec): Parsed {
  const flags: Record<string, string | boolean> = {};
  for (const f of spec.flags) {
    if (f.default !== undefined) flags[f.name] = f.default;
  }
  const positionals: string[] = [];
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--help") {
      help = true;
      continue;
    }
    if (tok.startsWith("--")) {
      let name = tok.slice(2);
      let inline: string | undefined;
      const eq = name.indexOf("=");
      if (eq >= 0) {
        inline = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      const flagSpec = spec.flags.find((f) => f.name === name);
      if (!flagSpec) {
        const gone = spec.removed?.find((r) => r.name === name);
        if (gone) throw new UsageError(`--${name} was removed in ${gone.since}${forScope(spec)}`, gone.instead);
        throw new UsageError(
          `unknown flag --${name}${forScope(spec)}`,
          validFlagsHint(spec),
        );
      }
      if (flagSpec.type === "boolean") {
        if (inline !== undefined) {
          throw new UsageError(
            `flag --${name} does not take a value`,
            validFlagsHint(spec),
          );
        }
        flags[name] = true;
      } else {
        let value = inline;
        if (value === undefined) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new UsageError(
              `flag --${name} requires a value`,
              `usage: --${name} <value> or --${name}=<value> (use the = form when the value starts with --)`,
            );
          }
          value = next;
          i++;
        }
        if (flagSpec.values && !flagSpec.values.includes(value)) {
          throw new UsageError(
            `invalid value '${value}' for --${name}`,
            `valid values: ${flagSpec.values.join(", ")}`,
          );
        }
        flags[name] = value;
      }
    } else if (tok.startsWith("-") && tok.length > 1) {
      throw new UsageError(
        `unknown flag ${tok}${forScope(spec)}`,
        `${validFlagsHint(spec)} (short flags are not supported)`,
      );
    } else {
      positionals.push(tok);
    }
  }

  if (!help) {
    const required = (spec.args ?? []).filter((a) => a.required);
    if (positionals.length < required.length) {
      const missing = required[positionals.length]!;
      throw new UsageError(
        `missing required argument <${missing.name}>${forScope(spec)}`,
        spec.examples[0] ?? `run '${spec.name} --help'`,
      );
    }
  }

  return { positionals, flags, help };
}

export interface NumberFlagOptions {
  /** Whole numbers only (default false: "8.5" is accepted). */
  integer?: boolean;
  /** Value returned when the flag is absent. Without it an absent flag returns undefined. */
  fallback?: number;
  /** Shown in the suggestion: "e.g. --<name> <example>". */
  example: string;
}

/**
 * A positive number from a string flag. Accepts digits with an optional fraction (no sign,
 * exponent, hex or spaces). Throws UsageError(`invalid --${name} '${raw}'`,
 * `use a positive ${integer ? "whole " : ""}number, e.g. --${name} ${example}`).
 */
export function positiveFlag(parsed: Parsed, name: string, opts: NumberFlagOptions & { fallback: number }): number;
export function positiveFlag(parsed: Parsed, name: string, opts: NumberFlagOptions): number | undefined;
export function positiveFlag(parsed: Parsed, name: string, opts: NumberFlagOptions): number | undefined {
  const raw = parsed.flags[name];
  if (raw === undefined) return opts.fallback;
  const form = opts.integer ? /^\d+$/ : /^\d+(\.\d+)?$/;
  if (typeof raw === "string" && form.test(raw) && Number(raw) > 0) return Number(raw);
  throw new UsageError(
    `invalid --${name} '${String(raw)}'`,
    `use a positive ${opts.integer ? "whole " : ""}number, e.g. --${name} ${opts.example}`,
  );
}
