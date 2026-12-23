/** Fails when anything but `applesauce-*` is used as a Nostr library. */
const FORBIDDEN =
  /(?:from\s+|import\s*\(\s*|import\s+)["'](?:npm:|jsr:)?(?:nostr-tools|@nostr-dev-kit\/|@nostrify\/|@nostr\/|@napplet\/|nostr-)/;
const roots = ["main.ts", "src", "scripts"];
const found: string[] = [];

async function scan(path: string): Promise<void> {
  const info = await Deno.stat(path);
  if (info.isDirectory) {
    for await (const entry of Deno.readDir(path)) await scan(`${path}/${entry.name}`);
    return;
  }
  if (!path.endsWith(".ts")) return;
  (await Deno.readTextFile(path)).split("\n").forEach((line, i) => {
    if (FORBIDDEN.test(line)) found.push(`${path}:${i + 1}: ${line.trim()}`);
  });
}

for (const root of roots) await scan(root);
const imports = JSON.parse(await Deno.readTextFile("deno.json")).imports as Record<string, string>;
for (const [name, target] of Object.entries(imports)) {
  if (/^(npm|jsr):(nostr-tools|@nostr|@napplet|nostr-)/.test(target)) found.push(`deno.json: ${name} -> ${target}`);
}
if (found.length) {
  console.error(`Only applesauce-* may be used as a Nostr library:\n${found.join("\n")}`);
  Deno.exit(1);
}
