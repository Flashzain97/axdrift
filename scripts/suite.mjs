// One test process keeps browser use serial on small machines. Node 20.0
// does not expand test globs on Windows or implement --test-concurrency.
import { readdirSync } from "node:fs";
const dir = new URL("../dist/test/", import.meta.url);
const files = readdirSync(dir).filter(file => file.endsWith(".test.js")).sort();
if (!files.length) throw new Error("No compiled tests found");
for (const file of files) await import(new URL(file, dir));
