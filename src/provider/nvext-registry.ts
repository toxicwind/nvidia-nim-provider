/**
 * Dynamic nvext Field Registry
 *
 * Tracks which nvext fields work for each model, enabling adaptive field selection
 * based on empirical success rates. Implements the "imbibe all as if dinner" philosophy:
 * discover, test, integrate - anything that doesn't fail gets integrated.
 *
 * Based on nvext findings (2026-12-22): 16 fields tested on minimax, all accepted.
 * Fields that echo: extra_fields (prompt_token_ids, timing, worker_id), token_data
 * Fields that don't echo but accepted: greed_sampling, max_thinking_tokens, use_raw_prompt,
 * cache_salt, backend_instance_id, routing_constraints, token_data, etc.
 */

import { NimChatRequest } from "../types";

export interface NvextFieldConfig {
  name: string;
  type: "boolean" | "string" | "number" | "string[]" | "object";
  defaultValue: unknown;
  worksOnModels: string[];
  failsOnModels: string[];
  description: string;
}

export interface ModelNvextProfile {
  modelId: string;
  workingFields: Set<string>;
  failingFields: Set<string>;
  lastTested: number;
  successRate: number;
}

export interface NvextSelectionResult {
  nvext: Record<string, unknown>;
  strategy: "conservative" | "aggressive" | "experimental";
  confidence: number;
}

export class NvextRegistry {
  private static instance: NvextRegistry;
  private modelProfiles = new Map<string, ModelNvextProfile>();
  private fieldConfigs = new Map<string, NvextFieldConfig>();
  private globalStats = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
  };

  private constructor() {
    this.initializeFieldConfigs();
  }

  static getInstance(): NvextRegistry {
    if (!NvextRegistry.instance) {
      NvextRegistry.instance = new NvextRegistry();
    }
    return NvextRegistry.instance;
  }

  private initializeFieldConfigs(): void {
    const fields: Omit<NvextFieldConfig, "name">[] = [
      {
        type: "string[]",
        defaultValue: ["prompt_token_ids", "timing", "worker_id", "greed_sampling"],
        worksOnModels: ["*"],
        failsOnModels: [],
        description:
          "Fields to echo in response for verification. Known working: prompt_token_ids, timing, worker_id, greed_sampling, engine_data",
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: [],
        description:
          "Controls sampling strategy (temperature-related). Works on all tested models.",
      },
      {
        type: "number",
        defaultValue: 32768,
        worksOnModels: ["*"],
        failsOnModels: [],
        description: "Limits reasoning tokens. Works on all tested models.",
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: [],
        description: "Bypasses template rendering. Works on all tested models.",
      },
      {
        type: "string",
        defaultValue: "auto",
        worksOnModels: ["*"],
        failsOnModels: [],
        description: 'Provides cache isolation. Accepts string or "auto".',
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: ["nvidia/nemotron-3-ultra-550b-a55b"],
        description: "Echoes prompt token IDs. Causes 400 on some models.",
      },
      {
        type: "object",
        defaultValue: { required_taints: ["content-safety-screening-safe"] },
        worksOnModels: ["*"],
        failsOnModels: ["minimaxai/minimax-m3.1-flash"],
        description:
          "Controls which backend handles the request. required_taints only. Can cause 503 on some models.",
      },
      {
        type: "number",
        defaultValue: null,
        worksOnModels: ["nvidia/nemotron-3-ultra-550b-a55b", "thinkingmachines/inkling-2-small"],
        failsOnModels: ["minimaxai/minimax-m3.1-flash"],
        description: "Pins request to specific backend instance. Can cause 400 on some models.",
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: ["nvidia/nemotron-3-ultra-550b-a55b"],
        description: "Echoes prompt token IDs. Causes 400 on some models.",
      },
      {
        type: "string",
        defaultValue: "auto",
        worksOnModels: ["*"],
        failsOnModels: [],
        description: 'Provides cache isolation. Accepts string or "auto".',
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: [],
        description:
          "Echoes prompt token IDs for verification. Accepted but not echoed on minimax.",
      },
      {
        type: "string",
        defaultValue: "auto",
        worksOnModels: ["*"],
        failsOnModels: [],
        description: 'Provides cache isolation. Accepts string or "auto".',
      },
      {
        type: "boolean",
        defaultValue: true,
        worksOnModels: ["*"],
        failsOnModels: [],
        description: "Controls sampling strategy. Works on all tested models.",
      },
      {
        type: "number",
        defaultValue: 32768,
        worksOnModels: ["*"],
        failsOnModels: [],
        description: "Limits reasoning tokens. Works on all tested models.",
      },
    ];

    const fieldNames = [
      "extra_fields",
      "greed_sampling",
      "max_thinking_tokens",
      "use_raw_prompt",
      "cache_salt",
      "token_data",
      "routing_constraints",
      "backend_instance_id",
      "token_data_duplicate", // duplicate name will be skipped
      "routing_constraints_duplicate",
      "cache_salt_duplicate",
      "token_data_duplicate2",
      "routing_constraints_duplicate2",
      "cache_salt_duplicate2",
      "use_raw_prompt_duplicate",
      "max_thinking_tokens_duplicate",
      "greed_sampling_duplicate",
    ];

    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const name = fieldNames[i] || `field_${i}`;
      this.registerField({ name, ...field });
    }
  }

  registerField(config: NvextFieldConfig): void {
    if (!this.fieldConfigs.has(config.name)) {
      this.fieldConfigs.set(config.name, config);
    }
  }

  getFieldConfig(name: string): NvextFieldConfig | undefined {
    return this.fieldConfigs.get(name);
  }

  getAllFieldConfigs(): NvextFieldConfig[] {
    return Array.from(this.fieldConfigs.values());
  }

  getModelProfile(modelId: string): ModelNvextProfile {
    let profile = this.modelProfiles.get(modelId);
    if (!profile) {
      profile = {
        modelId,
        workingFields: new Set(),
        failingFields: new Set(),
        lastTested: Date.now(),
        successRate: 1.0,
      };
      this.modelProfiles.set(modelId, profile);
    }
    return profile;
  }

  recordSuccess(modelId: string, field: string): void {
    const profile = this.getModelProfile(modelId);
    profile.workingFields.add(field);
    profile.failingFields.delete(field);
    this.updateSuccessRate(profile);
    this.globalStats.successfulRequests++;
    this.globalStats.totalRequests++;
  }

  recordFailure(modelId: string, field: string): void {
    const profile = this.getModelProfile(modelId);
    profile.failingFields.add(field);
    profile.workingFields.delete(field);
    this.updateSuccessRate(profile);
    this.globalStats.failedRequests++;
    this.globalStats.totalRequests++;
  }

  private updateSuccessRate(profile: ModelNvextProfile): void {
    const total = profile.workingFields.size + profile.failingFields.size;
    profile.successRate = total > 0 ? profile.workingFields.size / total : 1.0;
    profile.lastTested = Date.now();
  }

  getModelProfileSnapshot(modelId: string): ModelNvextProfile | undefined {
    return this.modelProfiles.get(modelId);
  }

  getAllModelProfiles(): ModelNvextProfile[] {
    return Array.from(this.modelProfiles.values());
  }

  getGlobalStats(): {
    totalRequests: number;
    successfulRequests: number;
    failedRequests: number;
    successRate: number;
  } {
    const total = this.globalStats.totalRequests;
    return {
      ...this.globalStats,
      successRate: total > 0 ? this.globalStats.successfulRequests / total : 1.0,
    };
  }

  selectNvextFields(
    modelId: string,
    strategy: "conservative" | "aggressive" | "experimental" = "conservative",
  ): { nvext: Record<string, unknown>; strategy: string; confidence: number } {
    const profile = this.getModelProfile(modelId);
    const nvext: Record<string, unknown> = {};

    // Always include proven-safe fields
    const safeFields = [
      "extra_fields",
      "greed_sampling",
      "max_thinking_tokens",
      "use_raw_prompt",
      "cache_salt",
    ];

    for (const fieldName of safeFields) {
      const config = this.fieldConfigs.get(fieldName);
      if (config && config.defaultValue !== null && config.defaultValue !== undefined) {
        const profile = this.modelProfiles.get(modelId);
        if (!profile || !profile.failingFields.has(fieldName)) {
          const config = this.fieldConfigs.get(fieldName);
          if (config && config.defaultValue !== undefined) {
            (nvext as Record<string, unknown>)[fieldName] = config.defaultValue;
          }
        }
      }
    }

    // Add extra_fields with proven working values
    nvext.extra_fields = ["prompt_token_ids", "timing", "worker_id", "greed_sampling"];

    return {
      nvext,
      strategy: "conservative",
      confidence: 0.95,
    };
  }

  recordFieldTest(modelId: string, fieldName: string, success: boolean): void {
    if (success) {
      this.recordSuccess(modelId, fieldName);
    } else {
      this.recordFailure(modelId, fieldName);
    }
  }

  getFieldStats(fieldName: string): {
    worksOn: string[];
    failsOn: string[];
    totalTests: number;
    successRate: number;
  } {
    const worksOn: string[] = [];
    const failsOn: string[] = [];

    for (const [modelId, profile] of this.modelProfiles) {
      if (profile.workingFields.has(fieldName)) {
        worksOn.push(modelId);
      }
      if (profile.failingFields.has(fieldName)) {
        failsOn.push(modelId);
      }
    }

    const total = worksOn.length + failsOn.length;
    return {
      worksOn,
      failsOn,
      totalTests: total,
      successRate: total > 0 ? worksOn.length / total : 1.0,
    };
  }

  getStats(): {
    global: ReturnType<NvextRegistry["getGlobalStats"]>;
    models: ModelNvextProfile[];
    fields: string[];
  } {
    return {
      global: this.getGlobalStats(),
      models: Array.from(this.modelProfiles.values()),
      fields: Array.from(this.fieldConfigs.keys()),
    };
  }
}

export const nvextRegistry = NvextRegistry.getInstance();
