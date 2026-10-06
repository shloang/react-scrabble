import { defineConfig, normalizePath } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";

const privateStorageFiles = [
  process.env.GAME_STATE_FILE || 'data/game-state.json',
  process.env.GAME_CRED_FILE || 'data/credentials.json',
  process.env.PLAYER_STATS_FILE || 'data/player-stats.json',
].flatMap(file => {
  const absolute = normalizePath(path.resolve(file));
  return [absolute, `${absolute}.tmp`];
});

export default defineConfig({
  plugins: [
    react(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== "production" &&
    process.env.REPL_ID !== undefined
      ? [
          await import("@replit/vite-plugin-cartographer").then((m) =>
            m.cartographer(),
          ),
          await import("@replit/vite-plugin-dev-banner").then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  root: path.resolve(import.meta.dirname, "client"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    fs: {
      strict: true,
      // Only frontend sources/dependencies are public, never the saved bag.
      allow: ['client', 'shared', 'attached_assets', 'node_modules'].map(dir => path.resolve(import.meta.dirname, dir)),
      deny: ["**/.*", "**/*.{crt,pem}", ...privateStorageFiles],
    },
  },
});
