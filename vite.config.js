import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  // Relative base + single-file build: one self-contained index.html that
  // works under any path (GitHub Pages project site, self-hosted subdir, ...).
  base: './',
  plugins: [tailwindcss(), viteSingleFile()],
  server: {
    // Twitch embeds require the `parent` param to match the serving hostname.
    // Serve on localhost so the embeds work out of the box.
    host: 'localhost',
    port: 5173,
    strictPort: true,
  },
});