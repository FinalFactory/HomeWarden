import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.js";

/** The one place that builds an API client: gateway URL + bearer token only, never an API key. */
export function createAnthropicClient(config: Config): Anthropic {
  return new Anthropic({
    baseURL: config.anthropic.baseURL,
    authToken: config.anthropic.authToken,
    apiKey: null,
    timeout: 90_000,
    maxRetries: 2,
  });
}
