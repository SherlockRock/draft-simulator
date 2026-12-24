import { defineConfig, loadEnv } from "vite";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import solidPlugin from "vite-plugin-solid";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findCertPath(): string | null {
    const localPath = ".";
    const sharedPath = path.join(os.homedir(), ".config/local-certs");

    if (fs.existsSync(path.join(localPath, "localhost+2.pem"))) {
        return localPath;
    }
    if (fs.existsSync(path.join(sharedPath, "localhost+2.pem"))) {
        return sharedPath;
    }
    return null;
}

function isChampionPortrait(filePath: string): boolean {
    const name = path.basename(filePath);
    return name.endsWith("Square.webp") && name !== "BlankSquare.webp";
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), "");
    const certPath = env.VITE_ENVIRONMENT === "development" ? findCertPath() : null;

    return {
        plugins: [solidPlugin()],
        resolve: {
            dedupe: ["solid-js", "solid-js/web", "solid-js/store"]
        },
        build: {
            // Champion portraits (src/assets/*Square.webp) are imported eagerly by
            // utils/constants.ts. Most are under Vite's 4 KB inline limit, so they were
            // inlined as base64 into the entry chunk: ~680 KB that every visitor
            // downloaded and parsed before first paint, even on pages with no
            // portraits. Emit them as hashed files instead; the browser fetches only
            // the ones a page shows and caches them across deploys. BlankSquare is
            // the empty-slot placeholder shown everywhere, so it stays inline.
            assetsInlineLimit: (filePath: string) =>
                isChampionPortrait(filePath) ? false : undefined
        },
        server: {
            https: certPath
                ? {
                      key: fs.readFileSync(path.join(certPath, "localhost+2-key.pem")),
                      cert: fs.readFileSync(path.join(certPath, "localhost+2.pem"))
                  }
                : undefined,
            proxy: {
                "/api": {
                    target: env.VITE_API_URL,
                    changeOrigin: true,
                    secure: false
                }
            },
            watch: {
                usePolling: true
            }
        }
    };
});
