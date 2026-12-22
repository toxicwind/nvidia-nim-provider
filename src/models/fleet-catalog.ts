/**
 * Fleet contract 10 — FLEET CATALOG AWARENESS.
 *
 * Providers adapters read the fleet catalogs (nvidia-starfleet-client
 * providers/{mimetite,omp,tau}.py pattern):
 *   - mimetite: ~/.mimetite/models.yml (default baseUrl http://127.0.0.1:25193/v1,
 *     apiKey ${NVIDIA_API_KEY} env-ref)
 *   - omp: ~/.omp/agent/models.yml
 *   - tau: $TAU_HOME/models.yaml or ~/.tau/models.yaml
 *
 * Header resolution: catalog api_key_ref -> env. Secrets NEVER live in config
 * (env refs only): a literal value in a catalog file is never treated as a
 * key. Dependency-free line parser scoped to the fleet's known catalog layout;
 * unreadable files are skipped and recorded (best-effort awareness).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type FleetCatalogSource = "mimetite" | "omp" | "tau";

export interface FleetCatalogEntry {
  readonly provider: string;
  readonly source: FleetCatalogSource;
  readonly file: string;
  readonly baseUrl?: string;
  /** Env reference such as `${NVIDIA_API_KEY}`; never a literal secret. */
  readonly apiKeyRef?: string;
}

export interface FleetCatalogOptions {
  readonly homedir?: string;
  readonly tauHome?: string;
}

const warnings: string[] = [];

/** Warnings collected while scanning catalogs (unreadable/malformed files). */
export function getFleetCatalogWarnings(): readonly string[] {
  return warnings;
}

export function resetFleetCatalogWarnings(): void {
  warnings.length = 0;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Minimal YAML-subset parser for the fleet catalog layout: a top-level
 * `providers:` (or `models:`) block of 2-space-indented entries, each with
 * 4-space-indented `baseUrl` / `api_key_ref` fields. Flow-style mappings and
 * deeper nesting are unsupported by design — awareness, not a YAML engine.
 */
export function parseCatalogYaml(text: string): Omit<FleetCatalogEntry, "source" | "file">[] {
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  const entries: Array<{ provider: string; baseUrl?: string; apiKeyRef?: string }> = [];
  let current: { provider: string; baseUrl?: string; apiKeyRef?: string } | undefined;

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "");
    if (line.trim().length === 0) {
      continue;
    }
    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      const keyMatch = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line.trim());
      inBlock = keyMatch !== null && (keyMatch[1] === "providers" || keyMatch[1] === "models");
      // Flow-style (`providers: [ ... ]` or inline `{...}`) is unsupported.
      if (inBlock && keyMatch !== null && keyMatch[2].length > 0) {
        inBlock = false;
      }
      current = undefined;
      continue;
    }

    if (!inBlock) {
      continue;
    }

    if (indent === 2) {
      const nameMatch = /^([\w.-]+):\s*$/.exec(line.trim());
      if (nameMatch) {
        current = { provider: nameMatch[1] };
        entries.push(current);
      } else {
        current = undefined;
      }
      continue;
    }

    if (current === undefined) {
      continue;
    }
    const fieldMatch = /^([\w-]+):\s*(.*)$/.exec(line.trim());
    if (fieldMatch === null) {
      continue;
    }
    const [, field, rawValue] = fieldMatch;
    const value = stripQuotes(rawValue);
    if (field === "baseUrl" && value.length > 0) {
      current.baseUrl = value;
    } else if (field === "api_key_ref" && value.length > 0) {
      current.apiKeyRef = value;
    }
  }

  return entries.map((entry) => ({
    provider: entry.provider,
    ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.apiKeyRef !== undefined ? { apiKeyRef: entry.apiKeyRef } : {}),
  }));
}

function readFileOrNull(file: string): string | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    warnings.push(`unreadable catalog file ${file}: ${String(error)}`);
    return undefined;
  }
}

function scanFile(file: string, source: FleetCatalogSource): FleetCatalogEntry[] {
  const text = readFileOrNull(file);
  if (text === undefined) {
    return [];
  }
  return parseCatalogYaml(text).map((entry) => ({ ...entry, source, file }));
}

/**
 * Scan the three known fleet catalog layouts under `homedir` (and `tauHome`
 * for tau, when set). mimetite first — its adapter is the fleet default.
 */
export function loadFleetCatalogEntries(
  options: FleetCatalogOptions = {},
): FleetCatalogEntry[] {
  const home = options.homedir ?? homedir();
  const tauHome = options.tauHome;
  const entries: FleetCatalogEntry[] = [
    ...scanFile(path.join(home, ".mimetite", "models.yml"), "mimetite"),
    ...scanFile(path.join(home, ".omp", "agent", "models.yml"), "omp"),
    ...scanFile(path.join(tauHome ?? path.join(home, ".tau"), "models.yaml"), "tau"),
  ];
  return entries;
}

const ENV_REF_PATTERN = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const BARE_ENV_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Resolve the first catalog api_key_ref that points at an env var present in
 * `env`. Env refs only (contract 10/11): a literal value in a catalog file is
 * never returned as a key.
 */
export function resolveFleetCatalogKey(
  entries: ReadonlyArray<Pick<FleetCatalogEntry, "apiKeyRef">>,
  env: Record<string, string | undefined>,
): string | undefined {
  for (const entry of entries) {
    const ref = entry.apiKeyRef;
    if (ref === undefined) {
      continue;
    }
    const wrapped = ENV_REF_PATTERN.exec(ref);
    const name = wrapped !== null ? wrapped[1] : BARE_ENV_PATTERN.test(ref) ? ref : undefined;
    if (name === undefined) {
      continue;
    }
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}