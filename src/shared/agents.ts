import type { Route } from "./types.js";

/** Display names are independent of the integration transport. */
export function agentLabel(agent: string): string {
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}

/** Human-readable model name without the agent prefix or integration transport. */
export function modelShortLabel(route: Pick<Route, "model" | "effort"> & { backend?: string }): string {
  const model = route.model ?? "Default";
  const gpt = /^gpt-([\d.]+)-(.+)$/.exec(model);
  const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
  const name = gpt ? `${gpt[2]!.split("-").map(title).join(" ")} ${gpt[1]}` : model;
  return `${name}${route.effort ? ` ${title(route.effort)}` : ""}`;
}

/** Human-readable names never include the integration transport. */
export function modelLabel(route: Pick<Route, "agent" | "model" | "effort"> & { backend?: string }): string {
  return `${agentLabel(route.agent)}/${modelShortLabel(route)}`;
}
