import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { RoleName } from "../shared/contracts";
import { allowedModel, economicalModel, HIGH_EFFORT_ROLES, refusedModel } from "../shared/model-rules.mjs";

/**
 * The model and effort a new Alliance agent launches with. The live catalog of the target role is
 * the truth: an explicit model or effort it offers is used as given, for every role, subject to
 * hard harness rules (AGY runs Gemini only). An omitted model uses the configured economical
 * preference (from routing.json) before falling back to the harness default; an omitted effort
 * defaults to "high" for hq, lead and lens whenever the model offers it.
 */
export function chooseModel(
  role: RoleName,
  harness: string,
  catalog: AgentModelDefinition[],
  model?: string,
  effort?: string,
  preferredEconomical?: string[],
) {
  if (model && !allowedModel(harness, model)) throw new Error(refusedModel(model));
  const listed = catalog.filter((entry) => entry.isSelectable !== false && allowedModel(harness, entry.id));
  // Resolve only catalog-declared aliases; never infer an exact model from "opus" or "latest".
  const requested = model
    ? listed.find((entry) => entry.id === model || entry.aliases?.includes(model))
    : undefined;
  if (model && !requested) throw new Error(`Model ${model} is unavailable in the ${harness} ${role} catalog`);
  const economical = economicalModel(
    harness,
    listed.map((entry) => entry.id),
    preferredEconomical,
  );
  const chosen =
    requested ??
    listed.find((entry) => entry.id === economical) ??
    listed.find((entry) => entry.isDefault) ??
    listed[0];
  if (!chosen) throw new Error(`The ${harness} ${role} catalog offers no selectable model`);
  const options = chosen.thinkingOptions ?? [];
  if (effort && !options.some((option) => option.id === effort))
    throw new Error(
      `Effort ${effort} is unavailable for ${chosen.id}; it offers ${options.map((option) => option.id).join(", ") || "no effort choice"}`,
    );
  const preferred =
    !effort && HIGH_EFFORT_ROLES.has(role) ? options.find((option) => option.id === "high") : undefined;
  const fallback =
    preferred ?? options.find((option) => option.id === chosen.defaultThinkingOptionId || option.isDefault);
  return { model: chosen.id, thinkingOptionId: effort ?? fallback?.id };
}
