import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      output: {
        // Keep the renderer and the network client in their own chunks so a
        // change to game code does not invalidate the big vendor bundles.
        manualChunks(id: string) {
          if (id.includes('node_modules/three')) return 'three';
          if (id.includes('@supabase')) return 'supabase';
          return undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
  },
});
