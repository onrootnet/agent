import { chmodSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"], { stdio: "inherit" })
chmodSync("dist/cli.js", 0o755)
copyFileSync("src/client.html", "dist/client.html")
copyFileSync("src/computer.py", "dist/computer.py")

// tsc rewrites .ts specifiers in JavaScript but leaves them in declarations.
for (const name of readdirSync("dist").filter(name => name.endsWith(".d.ts"))) {
  const file = "dist/" + name
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(/(\.\/\w+)\.ts"/g, '$1.js"'))
}
