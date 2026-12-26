/**
 * A real pi model runtime whose only model is pi-ai's scripted provider, for
 * tests that run a child session's turns for real: no network, no credentials.
 */
import { fauxProvider, type FauxProviderHandle, type FauxResponseStep, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** Every `ModelRuntime.create` in the test answers with `responses`, in order; restore with `vi.restoreAllMocks`. */
export function scriptModel(responses: FauxResponseStep[]): FauxProviderHandle {
	const faux = fauxProvider();
	faux.setResponses(responses);
	const create = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		const runtime = await create({ ...options, credentials: new InMemoryCredentialStore(), modelsPath: null });
		runtime.registerNativeProvider(faux.provider);
		return runtime;
	});
	return faux;
}
