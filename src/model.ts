import { ChatCompletionsCompatibleProvider, echoModel, type ModelProvider } from "@future-agi/omega-core";
import type { ModelConfig } from "./config.ts";

/**
 * Both agents name this provider id, whichever model serves it. The id is part of the workflow graph,
 * so keeping it fixed lets a run that crashed on one model resume on another.
 */
export const MODEL_ID = "nightops-model";

export function createModel(config: ModelConfig): ModelProvider {
  if (config.model === "") return echoModel(MODEL_ID);
  return new ChatCompletionsCompatibleProvider({
    id: MODEL_ID,
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey })
  });
}

export function describeModel(config: ModelConfig): string {
  return config.model === "" ? "echo (keyless)" : `${config.model} via ${new URL(config.baseUrl).host}`;
}
