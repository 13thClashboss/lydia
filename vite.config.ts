import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// base './' so the built files work inside Capacitor (Android) and Tauri (Windows) wrappers.
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
});
