// Downloads sdpi-components 4.0.1 (MIT, Corsair Memory Inc.) next to the property inspectors, and checks its SHA-256.
// The file is part of the packed plugin, not of git: see README.md.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const SOURCE = "https://raw.githubusercontent.com/GeekyEggo/sdpi-components/v4.0.1/dist/sdpi-components.js";
const SHA256 = "f6c0dfd2ed68e18084b9952842b86e3850cf837d674704700c2a0718e0a24f6b";
const target = new URL("../com.streambullets.deck.sdPlugin/ui/sdpi-components.js", import.meta.url);

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

const kept = await readFile(target).catch(() => null);
if (kept === null || digest(kept) !== SHA256) {
  const response = await fetch(SOURCE);
  if (!response.ok) throw new Error(`sdpi-components download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== SHA256) throw new Error("sdpi-components download has a different SHA-256");
  await writeFile(target, bytes);
}
