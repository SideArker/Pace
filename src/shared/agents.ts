/** Display names are independent of the integration transport. */
export function agentLabel(agent: string): string {
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}
