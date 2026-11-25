import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defaultClientConditions, defineConfig } from 'vite'

export default defineConfig({
  build: {
    outDir: 'dist'
  },
  plugins: [react(), tailwindcss()],
  // The workspace packages are read from their sources (the
  // "@couriercrow/source" export condition), so the web app needs no build
  // of them first.
  resolve: {
    conditions: ['@couriercrow/source', ...defaultClientConditions]
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8787'
    }
  }
})
