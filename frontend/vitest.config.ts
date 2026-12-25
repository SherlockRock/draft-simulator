import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import solidPlugin from "vite-plugin-solid";
import { NEEDS_ISOLATION } from "./vitest.isolation";

// Shared vs isolated test projects: see vitest.isolation.ts.

const testFiles = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((file) => /\.test\.tsx?$/.test(file))
    .map((file) => join("src", file));
const isolatedFiles = testFiles.filter((file) =>
    NEEDS_ISOLATION.test(readFileSync(file, "utf8"))
);
const sharedFiles = testFiles.filter((file) => !isolatedFiles.includes(file));

export default defineConfig({
    // The solid plugin compiles JSX in .test.tsx files. Component tests opt
    // into jsdom per file with `// @vitest-environment jsdom`; utils tests stay
    // in node (memory solidjs_server_build_reconcile — browser conditions keep
    // solid-js/store on the browser build in BOTH environments). The same opt-in
    // is required for any .test.ts whose import graph merely reaches a .tsx file:
    // the plugin compiles every component to DOM output (generate: 'dom') regardless
    // of the importing test's environment, so module-scope delegateEvents() needs
    // `window` even when nothing is rendered.
    plugins: [solidPlugin()],
    resolve: {
        conditions: ["browser", "development"]
    },
    ssr: {
        resolve: {
            conditions: ["browser", "development"]
        }
    },
    test: {
        environment: "node",
        // Worker isolation is read per pool type from the root config (vitest
        // 3.2 ignores it on a project), so the shared project gets its own pool
        // type: threads without isolation. The isolated project stays on forks.
        poolOptions: { threads: { isolate: false } },
        projects: [
            { extends: true, test: { name: "isolated", include: isolatedFiles } },
            {
                extends: true,
                test: {
                    name: "shared",
                    include: sharedFiles,
                    pool: "threads",
                    isolate: false
                }
            }
        ]
    }
});
