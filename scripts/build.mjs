import { chmodSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

process.chdir(fileURLToPath(new URL("..", import.meta.url)))
const require = createRequire(import.meta.url)
rmSync("dist", { recursive: true, force: true })
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"], { stdio: "inherit" })
chmodSync("dist/cli.js", 0o755)

// tsc rewrites .ts specifiers in JavaScript but leaves them in declarations.
for (const name of readdirSync("dist").filter(name => name.endsWith(".d.ts"))) {
  const file = "dist/" + name
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(/(\.\/\w+)\.ts"/g, '$1.js"'))
}
