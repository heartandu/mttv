import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    // Twitch embeds require the `parent` param to match the serving hostname.
    // Serve on localhost so the embeds work out of the box.
    host: 'localhost',
    port: 5173,
    strictPort: true,
  },
});