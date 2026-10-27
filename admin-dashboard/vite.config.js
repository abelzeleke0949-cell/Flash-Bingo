import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // App.jsx imports the mini app's PromoBanner from ../frontend. Its `react`
  // import must resolve to this app's copy — two Reacts break hooks.
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    port: 5174,
    fs: {
      allow: ['.', '../frontend/src'],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      // Live dashboard updates ride on Socket.IO, which needs the websocket
      // upgrade proxied too — otherwise it tries this dev server and fails.
      '/socket.io': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        ws: true,
      }
    }
  }
})
