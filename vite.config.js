import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import mkcert from "vite-plugin-mkcert";

export default defineConfig({
  base: "/sku-scanner/",
  plugins: [react(), mkcert()],
  server: {
    host: true, // Exposes your local IP (e.g., https://192.168.1.x:5173)
  },
});
