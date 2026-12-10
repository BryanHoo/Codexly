import {
  ApplicationPreferencesService,
  generateApplicationText,
  generationSwitch,
} from "@codexly/core";
import {
  isGenerationEnabled,
  type ApplicationPreferences,
} from "@codexly/protocol/application-preferences";
import type { ApplicationGenerationRequest } from "@codexly/protocol/application-generation";
import { MutationHttpError, type ServerRouteContext } from "./context.js";
import { originalErrorMessage } from "../error-message.js";

/** 在准备 Git 素材和检查幂等回执前读取当前开关。 */
export async function readAcpGenerationPreferences(
  context: ServerRouteContext,
  purpose: ApplicationGenerationRequest["purpose"],
): Promise<ApplicationPreferences | undefined> {
  if (context.capabilities.runtime !== "acp") return undefined;
  if (!context.localCatalogStore || !context.provider.generateText)
    throw new MutationHttpError("PROVIDER_ERROR", "ACP generation is unavailable", 503);
  const preferences = await new ApplicationPreferencesService(context.localCatalogStore, () =>
    context.settingsRepository.readGlobalSettings(),
  )
    .read()
    .catch((error: unknown) => {
      throw new MutationHttpError(
        "PROVIDER_ERROR",
        originalErrorMessage(error, "Could not read ACP generation preferences"),
        502,
      );
    });
  if (!isGenerationEnabled(preferences, generationSwitch[purpose]))
    throw new MutationHttpError("INVALID_REQUEST", "Application generation is disabled", 400);
  return preferences;
}

export async function generateAcpApplicationText(
  context: ServerRouteContext,
  preferences: ApplicationPreferences,
  cwd: string,
  request: ApplicationGenerationRequest,
  signal: AbortSignal,
): Promise<string> {
  const generate = context.provider.generateText?.bind(context.provider);
  if (!generate)
    throw new MutationHttpError("PROVIDER_ERROR", "ACP generation is unavailable", 503);
  try {
    return await generateApplicationText(preferences, cwd, request, signal, generate);
  } catch (error) {
    throw new MutationHttpError(
      "PROVIDER_ERROR",
      originalErrorMessage(error, "ACP generation failed"),
      502,
    );
  }
}
