// Which project an Ayo session belongs to, asked of the daemon. The Browser
// panel uses it to pick the folder a session's downloads are saved in.

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(source: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = source?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function lookupSessionProject(
	port: number,
	sessionId: string,
	fetchImpl: FetchLike,
	timeoutMs = 2_000,
): Promise<{ id: string; name: string } | null | undefined> {
	// null: the daemon answered and the session has no project.
	// undefined: it could not be found out, so callers must not assume "none".
	const base = `http://127.0.0.1:${port}/api/v1`;
	const get = async (route: string): Promise<Record<string, unknown> | undefined> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchImpl(`${base}${route}`, { signal: controller.signal });
			return response.ok ? record(await response.json()) : undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	};
	const sessionBody = await get(`/sessions/${encodeURIComponent(sessionId)}`);
	if (!sessionBody) return undefined;
	const id = text(sessionBody, "projectId") ?? text(record(sessionBody.session), "projectId");
	if (!id) return null;
	const projectBody = await get(`/projects/${encodeURIComponent(id)}`);
	if (!projectBody) return undefined;
	const name = text(projectBody, "name") ?? text(record(projectBody.project), "name") ?? id;
	return { id, name };
}
