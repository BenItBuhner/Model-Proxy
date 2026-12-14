import {
  isLegacyProviderType,
  type ProviderConfig,
  type ProviderType,
} from "@model-proxy/contracts/schemas/provider.ts";

import { providerConfigLoader } from "../config/provider-loader.ts";
import type { BaseProvider } from "./base.ts";
import { AnthropicProvider } from "./anthropic-provider.ts";
import { ClaudeSubscriptionProvider } from "./claude-subscription-provider.ts";
import { CodexProvider } from "./codex-provider.ts";
import { GeminiOpenAIProvider } from "./gemini-provider.ts";
import { OpenAIProvider } from "./openai-provider.ts";
import { OpenCodeProvider } from "./opencode-provider.ts";
import { KimiWebProvider } from "./kimi/kimi-web-provider.ts";
import { PrismAstraProvider } from "./prism/prism-astra-provider.ts";
import { SuperGrokProvider } from "./supergrok-provider.ts";
import { legacyProvidersEnabled } from "./legacy.ts";

type ProviderFactory = () => BaseProvider;

/**
 * Providers are fully data-driven: dropping a JSON file into
 * `config/providers/` is all it takes. The optional `type` field in the JSON
 * selects the runtime adapter; plain OpenAI-compatible upstreams (the vast
 * majority) need no type at all.
 */
const typeFactories: Record<ProviderType, (name: string) => BaseProvider> = {
  "openai-compat": (name) => new OpenAIProvider(name),
  anthropic: (name) => new AnthropicProvider(name),
  gemini: (name) => new GeminiOpenAIProvider(name),
  opencode: (name) => new OpenCodeProvider(name),
  codex: (name) => new CodexProvider(name),
  supergrok: (name) => new SuperGrokProvider(name),
  "prism-astra": (name) => new PrismAstraProvider(name),
  "kimi-web": (name) => new KimiWebProvider(name),
  "claude-subscription": (name) => new ClaudeSubscriptionProvider(name),
};

/** Well-known names keep their specialty adapters when `type` is omitted. */
const inferredTypeByName: Record<string, ProviderType> = {
  anthropic: "anthropic",
  gemini: "gemini",
  opencode: "opencode",
  codex: "codex",
  supergrok: "supergrok",
  "prism-astra": "prism-astra",
  "kimi-web": "kimi-web",
  "claude-subscription": "claude-subscription",
};

function resolveType(providerName: string, config: ProviderConfig): ProviderType {
  return config.type ?? inferredTypeByName[providerName] ?? "openai-compat";
}

export class LegacyProviderDisabledError extends Error {
  constructor(providerName: string) {
    super(
      `Provider '${providerName}' uses a legacy subscription/browser transport, which is disabled (MODEL_PROXY_LEGACY_PROVIDERS=off).`,
    );
    this.name = "LegacyProviderDisabledError";
  }
}

const customFactories = new Map<string, ProviderFactory>();

interface ProviderInstanceEntry {
  config: ProviderConfig;
  provider: BaseProvider;
}

/**
 * Instances keyed by the config object identity the loader handed out. The
 * loader returns the same object until the provider JSON changes on disk, so
 * a new object means the instance must be rebuilt with the fresh config.
 */
const instanceCache = new Map<string, ProviderInstanceEntry>();

export const providerRegistry = {
  getProvider(providerName: string): BaseProvider {
    const custom = customFactories.get(providerName);
    if (custom !== undefined) return custom();
    const config = providerConfigLoader.loadProvider(providerName);
    const cached = instanceCache.get(providerName);
    if (cached !== undefined && cached.config === config) return cached.provider;
    const type = resolveType(providerName, config);
    if (!legacyProvidersEnabled() && isLegacyProviderType(type)) {
      throw new LegacyProviderDisabledError(providerName);
    }
    const provider = typeFactories[type](providerName);
    instanceCache.set(providerName, { config, provider });
    return provider;
  },

  isValidProvider(providerName: string): boolean {
    if (customFactories.has(providerName)) return true;
    try {
      const config = providerConfigLoader.loadProvider(providerName);
      return legacyProvidersEnabled() || !isLegacyProviderType(resolveType(providerName, config));
    } catch {
      return false;
    }
  },

  /** True when the provider resolves to a legacy transport and those are switched off. */
  isDisabledLegacyProvider(providerName: string): boolean {
    if (legacyProvidersEnabled() || customFactories.has(providerName)) return false;
    try {
      const config = providerConfigLoader.loadProvider(providerName);
      return isLegacyProviderType(resolveType(providerName, config));
    } catch {
      return false;
    }
  },

  getAvailableProviders(): string[] {
    return Array.from(
      new Set([...providerConfigLoader.getAvailableProviders(), ...customFactories.keys()]),
    ).sort();
  },

  registerProvider(providerName: string, factory: ProviderFactory): void {
    customFactories.set(providerName, factory);
  },

  unregisterProvider(providerName: string): boolean {
    return customFactories.delete(providerName);
  },
};
