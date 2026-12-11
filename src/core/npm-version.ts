const PACKAGE_URL = "https://registry.npmjs.org/@sidearker%2fpace";

export async function latestNpmVersion(fetcher: typeof fetch = fetch, channel: "latest" | "dev" = "latest"): Promise<string | undefined> {
  try {
    const response = await fetcher(`${PACKAGE_URL}/${channel}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || Number(response.headers.get("content-length") ?? 0) > 16_384) return undefined;
    const body = await response.text();
    if (body.length > 16_384) return undefined;
    const version = (JSON.parse(body) as { version?: unknown }).version;
    return typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) && (channel === "dev" || !version.includes("-")) ? version : undefined;
  } catch {
    return undefined;
  }
}
