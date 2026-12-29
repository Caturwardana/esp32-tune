import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Build for the ESP32: single-page bundle, all relative paths so it serves
// from any subpath/IP.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    target: 'es2020',
  },
  server: {
    host: true,
    port: 5173,
  },
});
