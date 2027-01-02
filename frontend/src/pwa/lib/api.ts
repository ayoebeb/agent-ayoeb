import type { components } from "../../api/schema";

// The phone app talks to the daemon it was loaded from: the Connect Mobile
// listener. Every URL is relative to where the page lives, so the same build
// works on a LAN address, behind Tailscale serve, or behind a tunnel.

export type SessionView = components["schemas"]["ControllersSessionView"];
export type ProjectSummary = components["schemas"]["ProjectSummary"];
export type ConversationSnapshot = components["schemas"]["ConversationSnapshotResponse"];
export type ConversationMessage = components["schemas"]["ConversationMessageResponse"];
export type StandResponse = components["schemas"]["StandResponse"];
export type AttachmentInput = components["schemas"]["AttachmentInput"];

/** An error whose message is already a sentence for the person (a file that is too big). Any other Error is technical and is never shown as it is. */
export class PlainError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PlainError";
	}
}

/** An error answer of the daemon (its `{ code, message }` envelope) or a failed connection (status 0). */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string | undefined,
		message: string,
	) {
		super(message);
		this.name = "ApiError";
	}
	/** The password was refused: wrong, or changed on the PC since. */
	get isUnauthorized(): boolean {
		return this.status === 401;
	}
	/** Too many wrong passwords from this phone; the PC makes it wait. */
	get isLockedOut(): boolean {
		return this.status === 429;
	}
	/** The PC could not be reached at all. */
	get isOffline(): boolean {
		return this.status === 0;
	}
}

/**
 * The address the daemon's API starts at. The app lives at `<prefix>/m/`; a
 * reverse proxy may add a prefix, and the API sits under the same one.
 */
export function apiBaseUrl(location: Pick<Location, "origin" | "pathname"> = window.location): string {
	const at = location.pathname.indexOf("/m/");
	return location.origin + (at > 0 ? location.pathname.slice(0, at) : "");
}

type Query = Record<string, string | number | boolean | undefined>;

export type Api = {
	get<T>(path: string, query?: Query): Promise<T>;
	post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
	/** PUT, PATCH or DELETE, for the few routes that are not a GET or a POST (the assistant's settings). */
	send<T>(method: "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>;
	/**
	 * A file as it is, for showing from a blob. It carries the password in the
	 * Authorization header like every other call, never in the address. A file
	 * larger than `maxBytes` is refused before it is read (a 413 error).
	 */
	getBlob(path: string, query?: Query, maxBytes?: number): Promise<{ blob: Blob; type: string }>;
	/** Whether the PC answers (sends the password in the header, like every call). */
	probe(): Promise<boolean>;
};

export type ApiOptions = {
	/** Called when the PC refuses the password, so the app can ask for it again. */
	onUnauthorized?: () => void;
	baseUrl?: string;
	fetch?: typeof fetch;
};

function errorFrom(status: number, body: unknown): ApiError {
	const envelope = body && typeof body === "object" ? (body as { code?: unknown; message?: unknown; error?: unknown }) : {};
	const nested = envelope.error && typeof envelope.error === "object" ? (envelope.error as { code?: unknown; message?: unknown }) : {};
	const code = [envelope.code, nested.code].find((value): value is string => typeof value === "string" && value !== "");
	const message = [envelope.message, nested.message, envelope.error].find((value): value is string => typeof value === "string" && value !== "");
	return new ApiError(status, code, message ?? `Je pc antwoordde met een fout (${status})`);
}

/** A client that sends the connection password as a Bearer token on every call. */
export function createApi(password: string, options: ApiOptions = {}): Api {
	const send = options.fetch ?? ((input, init) => fetch(input, init));
	const base = (options.baseUrl ?? apiBaseUrl()).replace(/\/+$/, "");

	async function request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, query?: Query, body?: unknown, extra?: Record<string, string>): Promise<T> {
		const url = new URL(base + path);
		for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
		const headers: Record<string, string> = { Authorization: `Bearer ${password}`, Accept: "application/json", ...extra };
		if (body !== undefined) headers["Content-Type"] = "application/json";
		let response: Response;
		try {
			response = await send(url.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
		} catch {
			throw new ApiError(0, undefined, "Je pc is niet bereikbaar");
		}
		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : undefined;
		} catch {
			parsed = undefined;
		}
		if (!response.ok) {
			const failure = errorFrom(response.status, parsed);
			if (failure.isUnauthorized) options.onUnauthorized?.();
			throw failure;
		}
		return parsed as T;
	}

	async function blob(path: string, query?: Query, maxBytes?: number): Promise<{ blob: Blob; type: string }> {
		const url = new URL(base + path);
		for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
		let response: Response;
		try {
			response = await send(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${password}` }, cache: "no-store" });
		} catch {
			throw new ApiError(0, undefined, "Je pc is niet bereikbaar");
		}
		if (!response.ok) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(await response.text());
			} catch {
				parsed = undefined;
			}
			const failure = errorFrom(response.status, parsed);
			if (failure.isUnauthorized) options.onUnauthorized?.();
			throw failure;
		}
		const tooBig = () => new ApiError(413, "FILE_TOO_LARGE", "Het bestand is te groot voor je telefoon");
		const announced = Number(response.headers.get("Content-Length"));
		if (maxBytes !== undefined && announced > maxBytes) throw tooBig();
		let data: Blob;
		try {
			data = await response.blob();
		} catch {
			throw new ApiError(0, undefined, "Je pc is niet bereikbaar");
		}
		if (maxBytes !== undefined && data.size > maxBytes) throw tooBig();
		return { blob: data, type: (response.headers.get("Content-Type") ?? data.type).split(";")[0]!.trim().toLowerCase() };
	}

	return {
		get: (path, query) => request("GET", path, query),
		post: (path, body, headers) => request("POST", path, undefined, body ?? {}, headers),
		send: (method, path, body) => request(method, path, undefined, body),
		getBlob: blob,
		probe: () => probePc(base, send, password, options.onUnauthorized),
	};
}

/**
 * Whether the PC can be reached. It asks a small authenticated route
 * (`/api/v1/projects`): a browser adds origin headers that the daemon refuses on
 * the unauthenticated identity route, but accepts with the password. A failed
 * connection or a 5xx answer means offline; any other answer, a refused password
 * included (which also signs the phone out), means the PC answered.
 */
export async function probePc(
	baseUrl: string = apiBaseUrl(),
	send: typeof fetch = (input, init) => fetch(input, init),
	password = "",
	onUnauthorized?: () => void,
): Promise<boolean> {
	try {
		const response = await send(`${baseUrl.replace(/\/+$/, "")}/api/v1/projects`, {
			cache: "no-store",
			headers: { Authorization: `Bearer ${password}`, Accept: "application/json" },
		});
		if (response.status === 401) onUnauthorized?.();
		return response.status < 500;
	} catch {
		return false;
	}
}

/** Answers of the daemon that the person may see, in plain Dutch (notifications). */
const KNOWN_CODES: Record<string, string> = {
	WEBPUSH_INVALID_SUBSCRIPTION: "Je pc accepteert deze telefoon niet voor meldingen. Zet meldingen uit en weer aan.",
	WEBPUSH_ENDPOINT_NOT_ALLOWED: "Meldingen werken niet via de meldingsdienst van deze telefoon. Probeer het op een iPhone of Android-telefoon.",
	WEBPUSH_NOT_SUBSCRIBED: "Je pc kent deze telefoon niet meer. Zet meldingen uit en weer aan.",
	WEBPUSH_USER_CLIENT_REQUIRED: "Meldingen beheer je in de app op je telefoon of in Ayo op je pc.",
	ASSISTANT_OFF: "Je assistent staat uit. Zet hem aan en probeer het opnieuw.",
	ASSISTANT_CAPTURE_EMPTY: "Schrijf iets of voeg een foto toe.",
	ASSISTANT_CAPTURE_TOO_MANY_PHOTOS: "Je kunt maximaal 4 foto's tegelijk meegeven.",
	ASSISTANT_CAPTURE_NOT_A_PHOTO: "Je assistent kan alleen foto's bekijken.",
	ASSISTANT_CAPTURE_PHOTO_TOO_BIG: "Die foto is te groot. Kies een kleinere foto (tot 6 MB).",
	WEBPUSH_REMOVE: "Je pc kon deze telefoon niet van de lijst halen. Probeer het opnieuw.",
};

/** A message for the person, never a status code. */
export function describeError(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.isOffline) return "Je pc is niet bereikbaar. Staat Ayo aan, en staat Verbinden met je telefoon aan?";
		if (error.isUnauthorized) return "Het wachtwoord klopt niet, of het is op je pc veranderd.";
		if (error.isLockedOut) return "Te veel foute wachtwoorden. Wacht een minuut en probeer het opnieuw.";
		// The daemon's own sentences are English; the person gets one that says what to do.
		return (error.code && KNOWN_CODES[error.code]) || error.message;
	}
	// A browser or script error ("crypto.randomUUID is not a function") means nothing to the person.
	return error instanceof PlainError ? error.message : "Er ging iets mis";
}

/** What a message that did not go out says: the connection or password problem when that is it, otherwise one plain sentence. */
export function describeSendFailure(error: unknown): string {
	if (error instanceof ApiError && (error.isOffline || error.isUnauthorized || error.isLockedOut)) return describeError(error);
	return "Je bericht is niet verstuurd. Probeer het opnieuw.";
}
