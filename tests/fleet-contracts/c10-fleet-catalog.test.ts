/**
 * Fleet contract 10 — FLEET CATALOG AWARENESS.
 *
 * Providers adapters read mimetite (~/.mimetite models.yml or tau catalog;
 * default baseUrl http://127.0.0.1:25193/v1, apiKey ${NVIDIA_API_KEY}
 * env-ref), omp (~/.omp/agent/models.yml), tau ($TAU_HOME or ~/.tau
 * models.yaml). Header resolution: catalog api_key_ref -> env; secrets NEVER
 * in config (env refs only).
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadFleetCatalogEntries,
  parseCatalogYaml,
  resolveFleetCatalogKey,
} from "../../src/models/fleet-catalog";

const MIMETITE_YML = `
providers:
  mimetite:
    baseUrl: http://127.0.0.1:25193/v1
    api: openai-completions
    apiKey: \${NVIDIA_API_KEY}
    api_key_ref: \${NVIDIA_API_KEY}
  starfleet:
    baseUrl: https://integrate.api.nvidia.com/v1
    api_key_ref: \${NIM_API_KEY}
`;

const TAU_YAML = `
providers:
  starfleet:
    baseUrl: https://integrate.api.nvidia.com/v1
    api_key_ref: \${NVIDIA_API_KEY}
`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nim-fleet-catalog-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeCatalog(rel: string, text: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

describe("parseCatalogYaml", () => {
  it("extracts provider entries with baseUrl and api_key_ref", () => {
    const entries = parseCatalogYaml(MIMETITE_YML);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      provider: "mimetite",
      baseUrl: "http://127.0.0.1:25193/v1",
      apiKeyRef: "${NVIDIA_API_KEY}",
    });
    expect(entries[1]).toMatchObject({
      provider: "starfleet",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      apiKeyRef: "${NIM_API_KEY}",
    });
  });

  it("handles the tau models.yaml layout", () => {
    const entries = parseCatalogYaml(TAU_YAML);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ provider: "starfleet" });
  });

  it("returns nothing for empty or malformed input", () => {
    expect(parseCatalogYaml("")).toEqual([]);
    expect(parseCatalogYaml("providers: [not, a, mapping")).toEqual([]);
  });
});

describe("loadFleetCatalogEntries", () => {
  it("reads mimetite, omp, and tau catalogs from an injected home", () => {
    writeCatalog(".mimetite/models.yml", MIMETITE_YML);
    writeCatalog(".omp/agent/models.yml", TAU_YAML);
    writeCatalog(".tau/models.yaml", TAU_YAML);

    const entries = loadFleetCatalogEntries({
      homedir: root,
      tauHome: undefined,
    });
    expect(entries.length).toBeGreaterThanOrEqual(3);
    expect(entries.some((e) => e.source === "mimetite")).toBe(true);
    expect(entries.some((e) => e.source === "omp")).toBe(true);
    expect(entries.some((e) => e.source === "tau")).toBe(true);
  });

  it("honors TAU_HOME when set", () => {
    const tauHome = path.join(root, "custom-tau");
    writeCatalog("custom-tau/models.yaml", TAU_YAML);
    const entries = loadFleetCatalogEntries({ homedir: root, tauHome });
    expect(entries.some((e) => e.source === "tau" && e.provider === "starfleet")).toBe(true);
  });

  it("returns nothing when no catalog files exist", () => {
    expect(loadFleetCatalogEntries({ homedir: root, tauHome: undefined })).toEqual([]);
  });
});

describe("resolveFleetCatalogKey", () => {
  it("resolves ${ENV_VAR} refs from the environment (secrets never in config)", () => {
    const entries = parseCatalogYaml(MIMETITE_YML);
    const key = resolveFleetCatalogKey(entries, { NVIDIA_API_KEY: "nvapi-env-resolved" });
    expect(key).toBe("nvapi-env-resolved");
  });

  it("returns undefined when the referenced env var is unset", () => {
    const entries = parseCatalogYaml(MIMETITE_YML);
    expect(resolveFleetCatalogKey(entries, {})).toBeUndefined();
  });

  it("never treats a literal config value as a key (env refs only)", () => {
    const literalYml = `
providers:
  mimetite:
    baseUrl: http://127.0.0.1:25193/v1
    api_key_ref: nvapi-literal-should-not-be-used
`;
    const entries = parseCatalogYaml(literalYml);
    expect(resolveFleetCatalogKey(entries, { NVIDIA_API_KEY: undefined })).toBeUndefined();
  });
});
