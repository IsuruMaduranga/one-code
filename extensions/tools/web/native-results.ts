/**
 * Provider-native search results without pi-web-search's lossy truncateHead
 * wrapper: the answer, its sources and the other hits as data (the profile
 * words them), or a ProviderSearchError saying why there is no answer.
 */
import { applyCitations, type StreamResult } from "pi-web-search/src/api.ts";
import { isPlainObject } from "../../lib/core/plain-object.ts";
import type { ProviderSearchFailure } from "./text.ts";

export class ProviderSearchError extends Error {
	constructor(readonly failure: ProviderSearchFailure) {
		super(`provider-native search failed: ${failure.kind}`);
	}
}

/** Gemini numbers grounding chunks, but the transport lists resolved sources in citation order. */
function groundingForSources(result: StreamResult) {
	const { groundingMetadata, sources } = result;
	if (!groundingMetadata?.groundingSupports?.length || !sources?.length) return groundingMetadata;
	const sourceIndex = (title: unknown, url: unknown) => sources.findIndex((source) => source.title === title && source.url === url);
	const chunks: number[] = (groundingMetadata.groundingChunks ?? []).map(({ web }: { web?: { title?: string; uri?: string } }) => {
		if (!web) return -1;
		const hit = result.searchResults?.find(({ raw }) => isPlainObject(raw) && raw.uri === web.uri && raw.title === web.title);
		return sourceIndex(hit?.title ?? web.title, hit?.url ?? web.uri);
	});
	const citations = (result.citations ?? []).filter(isPlainObject);
	return {
		...groundingMetadata,
		groundingSupports: groundingMetadata.groundingSupports.map((support: { groundingChunkIndices?: number[] }) => {
			// Each citation retains its original support. Hits can merge after redirect resolution,
			// and the transport can also merge citations when two passages repeat the same text.
			const cited = citations.filter((row) => row.raw === support).map((row) => sourceIndex(row.title, row.url));
			const fromChunks = (support.groundingChunkIndices ?? []).map((index) => chunks[index]);
			return { ...support, groundingChunkIndices: [...new Set([...cited, ...fromChunks].filter((index) => index >= 0))] };
		}),
	};
}

export function nativeSearchResult(result: StreamResult) {
	if (result.nativeSearchUsed === false) throw new ProviderSearchError({ kind: "noSearch" });
	// The vendor substitutes this placeholder when the stream contains no answer text.
	if (!result.text.trim() || result.text.trim() === "No answer available.") throw new ProviderSearchError({ kind: "emptyAnswer" });
	const cited = applyCitations(result.text, groundingForSources(result));
	const sources = result.sources?.length ? result.sources : cited.sources;
	const failedSearch = result.searchResults?.find((item) => item.type === "web_search_tool_result_error");
	if (failedSearch) throw new ProviderSearchError({ kind: "searchError", status: failedSearch.status == null ? undefined : `${failedSearch.status}` });
	if (!sources.length && !result.searchResults?.some((item) => item.url)) throw new ProviderSearchError({ kind: "noResults" });
	const seen = new Set<string>();
	const extraResults = (result.searchResults ?? []).filter((item) => {
		if (!item.url || sources.some((source) => source.url === item.url)) return false;
		const key = `${item.title ?? ""}\t${item.url}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return {
		answer: cited.text,
		sources,
		extra: extraResults.map((item) => ({ title: item.title, url: item.url! })),
		details: {
			sources,
			providerKind: result.providerKind,
			nativeSearchUsed: result.nativeSearchUsed,
			nativeSearchEvents: result.nativeSearchEvents,
			nativeSearchCalls: result.nativeSearchCalls,
			searchQueries: result.searchQueries ?? result.groundingMetadata?.webSearchQueries,
			searchResults: result.searchResults,
			citations: result.citations,
			grounded: sources.length > 0 || (result.searchResults?.length ?? 0) > 0,
			resultCount: result.searchResults?.length || sources.length,
		},
	};
}
