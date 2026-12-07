// Links infra/node_modules to the pinned CDK toolchain in the hub checkout, so infra code
// resolves aws-cdk-lib, constructs, tsx and vitest like any installed dependency.
// The hub is found by its package name among this checkout's siblings, whatever the
// directories are called. Set WANDER_HUB to a hub checkout to skip the search.
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const infra = dirname(fileURLToPath(import.meta.url));
const isHub = (dir) => {
  try {
    const manifest = readFileSync(join(dir, "platform-cdk/package.json"), "utf8");
    return JSON.parse(manifest).name === "wander-platform-cdk";
  } catch {
    return false;
  }
};
function findHub() {
  if (process.env.WANDER_HUB) {
    const dir = resolve(process.env.WANDER_HUB);
    if (!isHub(dir)) throw new Error(`WANDER_HUB is not a hub checkout: ${dir}`);
    return dir;
  }
  const parent = resolve(infra, "../..");
  const found = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(parent, entry.name))
    .filter(isHub);
  if (found.length === 1) return found[0];
  throw new Error(
    found.length
      ? `Several hub checkouts found; set WANDER_HUB to one of: ${found.join(", ")}`
      : "No hub checkout beside this repository; clone it as a sibling or set WANDER_HUB"
  );
}
const target = join(findHub(), "platform-cdk/node_modules");
if (!existsSync(join(target, ".bin/tsc")))
  throw new Error(`Install the hub's platform-cdk dependencies first: ${target}`);
const link = join(infra, "node_modules");
let current;
try {
  const stat = lstatSync(link);
  if (!stat.isSymbolicLink()) throw new Error(`${link} exists and is not a link; remove it`);
  current = readlinkSync(link);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (current !== target) {
  if (current !== undefined) unlinkSync(link);
  symlinkSync(target, link, "dir");
}
