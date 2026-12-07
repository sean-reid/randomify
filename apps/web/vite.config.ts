import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

export default defineConfig(async () => ({
  plugins: [
    ...(await sveltekit({
      preprocess: vitePreprocess(),
      // The app is a pure client that talks to the API Worker over HTTP and uses
      // no Cloudflare bindings, so keep the dev platform emulation in memory
      // rather than persisting a local SQLite store.
      adapter: adapter({ platformProxy: { persist: false } }),
    })),
  ],
  define: {
    // The environment's API base, inlined at build time by each deploy. Empty
    // for local/preview builds, which fall back to host derivation.
    __RANDOMIFY_API__: JSON.stringify(process.env.PUBLIC_RANDOMIFY_API ?? ''),
  },
}));
