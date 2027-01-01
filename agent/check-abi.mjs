// Fails if a function or event in abi.mjs does not exist in the compiled contracts.
import fs from "node:fs";
import { Interface } from "ethers";
import { BOOK, PERP } from "./abi.mjs";
const art = (n) => JSON.parse(fs.readFileSync(new URL(`../engine/artifacts/contracts/${n}.sol/${n}.json`, import.meta.url))).abi;
let bad = 0;
for (const [name, mine] of [["CrepusaBook", BOOK], ["CrepusaPerp", PERP]]) {
  const real = new Interface(art(name));
  for (const f of new Interface(mine).fragments) {
    const sig = f.format("sighash");
    const hit = f.type === "event" ? real.getEvent(sig) : f.type === "error" ? real.getError(sig) : real.getFunction(sig);
    if (!hit) { console.log(`${name}: missing ${f.type} ${sig}`); bad++; }
  }
}
// ethers v6 returns tuples as Array subclasses: an output named like an Array member (at, map, length...) reads the method instead
for (const [name, mine] of [["CrepusaBook", BOOK], ["CrepusaPerp", PERP]]) {
  for (const f of new Interface(mine).fragments) for (const o of f.outputs || []) {
    if (o.name && o.name in Array.prototype) { console.log(`${name}.${f.name}: output "${o.name}" collides with Array.prototype.${o.name}`); bad++; }
  }
}
console.log(bad ? `${bad} mismatches` : "abi.mjs matches the compiled contracts");
process.exit(bad ? 1 : 0);
