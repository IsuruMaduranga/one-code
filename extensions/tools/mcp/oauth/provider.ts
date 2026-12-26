/**
 * An OAuthClientProvider for the MCP SDK, backed by the on-disk token store.
 *
 * The SDK's StreamableHTTPClientTransport drives the whole OAuth 2.1 flow
 * (discovery, dynamic client registration, PKCE, token exchange and refresh) and
 * calls into this provider for the three things only the host knows: where to
 * persist credentials (the store), where the redirect lands (the loopback URL),
 * and how to send the user to the authorization page (open a browser).
 *
 * One instance is scoped to one server for one flow; `redirectUrl` is fixed from
 * the loopback callback server. A non-interactive instance (startup reconnect
 * using stored tokens) is constructed without an opener and refuses to redirect.
 */

import { brand } from "../../../lib/profile/brand.mjs";
import type {
	OAuthClientInformationFull,
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomBytes } from "node:crypto";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { type OAuthServer, readAuth, type StoredAuth, updateAuth } from "./store.ts";
import { mcpResultText } from "../text.ts";

export class McpAuthenticationRequiredError extends Error {}

export interface McpOAuthProviderOptions {
	/** The server the credentials are bound to (name, URL and headers). */
	server: OAuthServer;
	/** Loopback redirect_uri; required for an interactive flow, omitted for silent reconnect. */
	redirectUrl?: string;
	/** Sends the user to the authorization URL (opens a browser). Interactive flows only. */
	openAuthorization?: (url: URL) => void;
	/** An abandoned sign-in must not persist late SDK callbacks. */
	signal?: AbortSignal;
	home?: string;
	env?: NodeJS.ProcessEnv;
}

export class McpOAuthProvider implements OAuthClientProvider {
	private readonly server: OAuthServer;
	private readonly _redirectUrl?: string;
	private openAuthorization?: (url: URL) => void;
	private readonly signal?: AbortSignal;
	private readonly home?: string;
	private readonly env?: NodeJS.ProcessEnv;

	/** Refresh tokens the server refused, to tell a spent one from one another call or session stored since. */
	private readonly refusedRefreshTokens = new Set<string>();
	/** The `state` issued for this flow's authorization request; the callback must echo it (RFC 8252 §8.9). */
	private issuedState?: string;
	/** The PKCE verifier of this flow: another session signing in to the server stores its own in the shared record. */
	private issuedVerifier?: string;

	constructor(options: McpOAuthProviderOptions) {
		this.server = options.server;
		this._redirectUrl = options.redirectUrl;
		this.openAuthorization = options.openAuthorization;
		this.signal = options.signal;
		this.home = options.home;
		this.env = options.env;
	}

	/**
	 * Read from disk each time: every running session shares the record, and a
	 * server that rotates refresh tokens leaves a kept copy useless once
	 * another session has refreshed.
	 */
	private load(): StoredAuth {
		return readAuth(this.server, this.home, this.env);
	}

	/** Merge a patch into the stored record. */
	private save(patch: Partial<StoredAuth>): void {
		this.signal?.throwIfAborted();
		updateAuth(this.server, patch, this.home, this.env);
	}

	get redirectUrl(): string | URL | undefined {
		// The SDK uses an absent redirect URI to select a non-interactive grant,
		// which skips refresh tokens. Silent reconnects still use the registered
		// authorization-code client; only opening a browser is disallowed.
		return this._redirectUrl ?? this.load().clientMetadata?.redirect_uris[0];
	}

	get clientMetadata(): OAuthClientMetadata {
		// A persisted metadata block keeps a re-registered client stable across
		// sessions; otherwise register as a public client using the loopback
		// redirect with the PKCE authorization-code grant.
		const stored = this.load().clientMetadata;
		if (stored) return stored;
		return {
			client_name: `${brand.name}`,
			redirect_uris: this._redirectUrl ? [this._redirectUrl] : [],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	}

	clientInformation(): OAuthClientInformationMixed | undefined {
		return this.load().clientInformation;
	}

	saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
		this.save({ clientInformation: clientInformation as OAuthClientInformationFull, clientMetadata: this.clientMetadata });
	}

	tokens(): OAuthTokens | undefined {
		return this.load().tokens;
	}

	/** `fetchFn`, noting each refresh token the server refuses: the SDK does not say which one it sent. */
	watchRefreshes(fetchFn: FetchLike): FetchLike {
		return async (input, init) => {
			const response = await fetchFn(input, init);
			const sent = init?.body instanceof URLSearchParams ? init.body.get("refresh_token") : null;
			if (sent && !response.ok) this.refusedRefreshTokens.add(sent);
			return response;
		};
	}

	saveTokens(tokens: OAuthTokens): void {
		this.save({ tokens });
	}

	/** Fresh per flow; the SDK puts it on the authorization URL. */
	state(): string {
		const issued = this.issuedState ?? randomBytes(16).toString("hex");
		this.issuedState = issued;
		return issued;
	}

	/** The state the loopback callback must carry back, or undefined before an authorization was started. */
	expectedState(): string | undefined {
		return this.issuedState;
	}

	/** The adopted connection can still refresh its tokens after its interactive callback closes. */
	endInteractiveSignIn(): void {
		this.openAuthorization = undefined;
	}

	redirectToAuthorization(authorizationUrl: URL): void {
		if (!this.openAuthorization) {
			throw new McpAuthenticationRequiredError(mcpResultText.needsAuthentication({ server: this.server.name }));
		}
		this.openAuthorization(authorizationUrl);
	}

	saveCodeVerifier(codeVerifier: string): void {
		this.save({ codeVerifier });
		this.issuedVerifier = codeVerifier;
	}

	codeVerifier(): string {
		const verifier = this.issuedVerifier ?? this.load().codeVerifier;
		if (!verifier) throw new Error("no PKCE code verifier saved for this authorization");
		return verifier;
	}

	saveDiscoveryState(state: OAuthDiscoveryState): void {
		this.save({ discoveryState: state });
	}

	discoveryState(): OAuthDiscoveryState | undefined {
		return this.load().discoveryState;
	}

	invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
		// The server refused a refresh token. When a parallel call or another
		// session refreshed first, the stored one is newer and the SDK's retry uses it.
		const stored = this.load().tokens?.refresh_token;
		if (scope === "tokens" && stored && this.refusedRefreshTokens.size > 0 && !this.refusedRefreshTokens.has(stored)) {
			this.signal?.throwIfAborted();
			return;
		}
		if (scope === "all" || scope === "verifier") this.issuedVerifier = undefined;
		this.save({
			clientInformation: scope === "all" || scope === "client" ? undefined : this.load().clientInformation,
			tokens: scope === "all" || scope === "tokens" ? undefined : this.load().tokens,
			codeVerifier: scope === "all" || scope === "verifier" ? undefined : this.load().codeVerifier,
			discoveryState: scope === "all" || scope === "discovery" ? undefined : this.load().discoveryState,
		});
	}
}
