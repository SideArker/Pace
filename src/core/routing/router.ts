import type { ModelOption, Route } from "../../shared/types.js";
import { isRecord } from "../../shared/config.js";

export type RoutingChoice = { id: string; description: string };
export type RoutingDecision = {
  contractVersion: "1";
  choice: string;
  abstained: false;
  confidence: number;
  probabilities: Record<string, number>;
};
export function validateDecision(
  value: unknown,
  options: RoutingChoice[],
): RoutingDecision {
  if (
    !isRecord(value) ||
    value.contractVersion !== "1" ||
    value.abstained !== false ||
    typeof value.choice !== "string" ||
    !options.some((option) => option.id === value.choice) ||
    typeof value.confidence !== "number" ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1 ||
    !isRecord(value.probabilities)
  )
    throw new Error("Invalid Vex routing decision");
  const probabilities = value.probabilities;
  if (
    Object.keys(probabilities).length !== options.length ||
    options.some(
      (option) =>
        typeof probabilities[option.id] !== "number" ||
        !Number.isFinite(probabilities[option.id]) ||
        (probabilities[option.id] as number) < 0 ||
        (probabilities[option.id] as number) > 1,
    )
  )
    throw new Error("Invalid Vex routing probabilities");
  const total = options.reduce(
    (sum, option) => sum + (probabilities[option.id] as number),
    0,
  );
  if (total <= 0 || total > 1.02)
    throw new Error("Invalid Vex routing probability total");
  const highest = options.reduce((best, option) =>
    (probabilities[option.id] as number) > (probabilities[best.id] as number)
      ? option
      : best,
  );
  if (value.choice !== highest.id)
    throw new Error("Vex routing choice does not match highest ranked option");
  return value as RoutingDecision;
}
export function routeChoices(models: ModelOption[]): RoutingChoice[] {
  const count = models.reduce((sum, model) => sum + Math.max(1, model.efforts.length), 0);
  if (count > 64) throw new Error("Vex routing supports at most 64 model and effort pairs. Narrow /models.");
  return models.flatMap((model, index) =>
    (model.efforts.length ? model.efforts : [undefined]).map((effort) => ({
      id: effort === undefined ? String(index) : `${index}:${effort}`,
      description: effort === undefined ? `${model.agent}/${model.backend}/${model.model} with native defaults` : `${model.agent}/${model.backend}/${model.model} at ${effort} reasoning`,
    })),
  );
}
export function chosenRoute(choice: string, models: ModelOption[]): Route {
  const match = /^(\d+)(?::(.+))?$/.exec(choice);
  const model = match ? models[Number(match[1])] : undefined;
  const effort = match?.[2];
  if (
    !model ||
    (effort === undefined ? model.efforts.length > 0 : !model.efforts.includes(effort))
  )
    throw new Error("Vex selected an unavailable route");
  return { agent: model.agent, backend: model.backend, model: model.model, ...(effort ? { effort } : {}) };
}
