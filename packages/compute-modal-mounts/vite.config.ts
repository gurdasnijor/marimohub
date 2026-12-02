import { libraryConfig } from '@marimo-hub/vite-config';

// One self-contained ESM file the Hub loads with MARIMOHUB_COMPUTE_LIBRARY: the built-in Modal
// backend, core and the Modal SDK are all bundled, since the Hub's image ships no node_modules
// and its own copies are not this adapter's.
export default libraryConfig({
	pack: {
		entry: ['src/index.ts'],
		platform: 'node',
		format: ['esm'],
		dts: false,
		deps: { alwaysBundle: [/./] },
	},
});
