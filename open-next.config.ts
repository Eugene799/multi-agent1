import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// `postbuild` (the host runs `bun run build`, which runs this) would otherwise make the adapter
// call `bun run build` again. Point it at the Next.js build instead.
const openNextConfig = {
	...defineCloudflareConfig({
		// For best results consider enabling R2 caching
		// See https://opennext.js.org/cloudflare/caching for more details
		// incrementalCache: r2IncrementalCache
	}),
	buildCommand: "next build",
};

export default openNextConfig;
