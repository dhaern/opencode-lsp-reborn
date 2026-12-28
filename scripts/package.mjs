// Assembles the published package in dist/npm from the bundles in dist/.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

const { name, version, type, license, description, repository, homepage } = JSON.parse(readFileSync("package.json", "utf8"))
const out = "dist/npm"
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const [from, to] of [
  ["dist/index.mjs", "index.mjs"],
  ["dist/tui.mjs", "tui.mjs"],
  ["LICENSE", "LICENSE"],
  ["node_modules/zod/LICENSE", "LICENSE.zod"],
  ["npm/README.md", "README.md"],
])
  cpSync(from, `${out}/${to}`)
const manifest = {
  name,
  version,
  type,
  license,
  description,
  exports: { ".": { import: "./index.mjs" }, "./tui": { import: "./tui.mjs" } },
  repository,
  homepage,
  publishConfig: { access: "public" },
}
writeFileSync(`${out}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`)
