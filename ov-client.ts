// A small HTTP client for the OpenViking REST API used by the plugin's server code.
// The API key never leaves this module: callers pass it in, requests use X-API-Key.

export class OpenVikingError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 0, code = "openviking_error") {
		super(message);
		this.name = "OpenVikingError";
		this.status = status;
		this.code = code;
	}
}

export type OpenVikingConnection = { readonly url: string; readonly apiKey: string };

export type OpenVikingMemoryHit = {
	readonly uri?: string;
	readonly abstract?: string | null;
	readonly overview?: string | null;
	readonly content?: string | null;
	readonly score?: number;
};

type RequestOptions = {
	readonly method?: string;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	readonly timeoutMs?: number;
};

export class OpenVikingClient {
	readonly #base: string;
	readonly #apiKey: string;

	constructor(connection: OpenVikingConnection) {
		this.#base = connection.url.replace(/\/+$/, "");
		this.#apiKey = connection.apiKey;
	}

	async #request<T>(path: string, options: RequestOptions = {}): Promise<T> {
		const controller = new AbortController();
		const timeoutMs = options.timeoutMs ?? 15000;
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(`${this.#base}${path}`, {
				method: options.method ?? "GET",
				headers: {
					Accept: "application/json",
					...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
					"X-API-Key": this.#apiKey,
					...(options.headers ?? {}),
				},
				...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
				signal: controller.signal,
			});
			const text = await response.text();
			let parsed: unknown;
			try {
				parsed = text === "" ? {} : JSON.parse(text);
			} catch {
				parsed = undefined;
			}
			const envelope = (parsed ?? {}) as {
				status?: string;
				result?: T;
				error?: { code?: string; message?: string } | string;
			};
			if (!response.ok || envelope.status === "error") {
				const code =
					typeof envelope.error === "object" && envelope.error !== null
						? (envelope.error.code ?? `http_${response.status}`)
						: `http_${response.status}`;
				const message =
					typeof envelope.error === "string"
						? envelope.error
						: (envelope.error?.message ?? `OpenViking request failed (${response.status})`);
				throw new OpenVikingError(message, response.status, code);
			}
			if (parsed === undefined) {
				throw new OpenVikingError("OpenViking returned a non-JSON response", response.status, "bad_response");
			}
			if (Object.hasOwn(envelope, "result")) return envelope.result as T;
			return parsed as T;
		} catch (error) {
			if (error instanceof OpenVikingError) throw error;
			if (controller.signal.aborted) {
				throw new OpenVikingError("OpenViking request timed out", 0, "timeout");
			}
			throw new OpenVikingError(
				error instanceof Error ? `OpenViking request failed: ${error.message}` : "OpenViking request failed",
				0,
				"network",
			);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Creates or fetches an OpenViking session; returns true when it was just created. */
	async ensureSession(options: {
		readonly sessionId: string;
		readonly memoryTypes: readonly string[];
		readonly commitMessages: number;
		readonly commitTokens: number;
	}): Promise<void> {
		const existing = await this.getSession(options.sessionId);
		if (existing !== null) return;
		try {
			await this.#request("/api/v1/sessions", {
				method: "POST",
				body: {
					session_id: options.sessionId,
					memory_policy: {
						self: { enabled: false },
						peer: { enabled: true },
						memory_types: [...options.memoryTypes],
					},
					auto_commit_policy: {
						pending_token_threshold: options.commitTokens,
						message_count_threshold: options.commitMessages,
						idle_timeout_seconds: 0,
						keep_recent_count: 0,
						min_commit_interval_seconds: 0,
					},
				},
			});
		} catch (error) {
			// Another worker or a previous attempt created it between the lookup and the create.
			if (error instanceof OpenVikingError && (error.status === 409 || /exist/i.test(error.message))) return;
			throw error;
		}
	}

	async getSession(sessionId: string): Promise<unknown | null> {
		try {
			return await this.#request(`/api/v1/sessions/${encodeURIComponent(sessionId)}?auto_create=false`);
		} catch (error) {
			if (error instanceof OpenVikingError && error.status === 404) return null;
			throw error;
		}
	}

	async batchAddMessages(
		sessionId: string,
		messages: readonly {
			readonly role: "user" | "assistant";
			readonly content: string;
			readonly peer_id: string;
			readonly source_message_ids?: readonly string[];
		}[],
	): Promise<void> {
		if (messages.length === 0) return;
		await this.#request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/batch`, {
			method: "POST",
			body: { messages },
		});
	}

	async commitSession(sessionId: string): Promise<{ readonly committed: boolean }> {
		const result = await this.#request<{ status?: string; archived?: boolean; reason?: string }>(
			`/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`,
			{ method: "POST", body: { keep_recent_count: 0 } },
		);
		return { committed: result.status === "accepted" || result.archived === true };
	}

	async deleteSession(sessionId: string): Promise<void> {
		try {
			await this.#request(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
		} catch (error) {
			if (error instanceof OpenVikingError && error.status === 404) return;
			throw error;
		}
	}

	async findInPeer(options: {
		readonly peerId: string;
		readonly query: string;
		readonly limit: number;
	}): Promise<readonly OpenVikingMemoryHit[]> {
		const result = await this.#request<{ memories?: readonly OpenVikingMemoryHit[] }>("/api/v1/search/find", {
			method: "POST",
			headers: { "X-OpenViking-Actor-Peer": options.peerId },
			timeoutMs: 4000,
			body: {
				query: options.query,
				target_uri: [`viking://~/peers/${options.peerId}/memories`],
				context_type: ["memory"],
				limit: options.limit,
			},
		});
		return result.memories ?? [];
	}

	async readContent(uri: string): Promise<string> {
		const result = await this.#request<unknown>(`/api/v1/content/read?uri=${encodeURIComponent(uri)}`);
		return typeof result === "string" ? result : JSON.stringify(result ?? "");
	}

	async deleteUri(uri: string): Promise<void> {
		await this.#request(`/api/v1/fs?uri=${encodeURIComponent(uri)}`, { method: "DELETE" });
	}
}
