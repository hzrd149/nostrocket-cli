import { expect } from "@std/expect";
import { MacKeychain, SecretServiceKeychain } from "../keychain.ts";

// Stand-ins for the platform tools: the real keychain is never touched. Each logs its argv, so the tests can prove the
// secret is not in it, and keeps entries as files.
const SECRET_TOOL = `#!/bin/sh
echo "$@" >> "$0.argv"
case "$1" in
  search) exit 1 ;;
  store) cat > "$0.entry" ;;
  lookup) cat "$0.entry" 2>/dev/null ;;
  clear) rm "$0.entry" 2>/dev/null ;;
esac`;
const SECURITY = `#!/bin/sh
echo "$@" >> "$0.argv"
case "$1" in
  default-keychain) exit 0 ;;
  -i) cat > "$0.stdin"; sed -n 's/.*-w "\\(.*\\)"$/\\1/p' "$0.stdin" > "$0.entry" ;;
  find-generic-password) cat "$0.entry" 2>/dev/null ;;
  delete-generic-password) rm "$0.entry" 2>/dev/null ;;
esac`;

async function withTool(script: string, fn: (path: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/tool`;
  await Deno.writeTextFile(path, script, { mode: 0o700 });
  const bus = Deno.env.get("DBUS_SESSION_BUS_ADDRESS");
  Deno.env.set("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent");
  try {
    await fn(path);
  } finally {
    if (bus === undefined) Deno.env.delete("DBUS_SESSION_BUS_ADDRESS");
    else Deno.env.set("DBUS_SESSION_BUS_ADDRESS", bus);
    await Deno.remove(dir, { recursive: true });
  }
}

for (
  const [name, script, create] of [
    ["secret-tool", SECRET_TOOL, (path: string) => new SecretServiceKeychain(path)],
    ["security", SECURITY, (path: string) => new MacKeychain(path)],
  ] as const
) {
  Deno.test(`${name}: a secret round-trips through stdin and never appears in argv`, async () => {
    await withTool(script, async (path) => {
      const keychain = create(path);
      expect(await keychain.available()).toBe(true);
      expect(await keychain.retrieve("/home/x y#1")).toBeUndefined();
      await keychain.store("/home/x y#1", "c2VjcmV0Cg==");
      expect(await keychain.retrieve("/home/x y#1")).toBe("c2VjcmV0Cg==");
      expect(await keychain.delete("/home/x y#1")).toBe(true);
      expect(await keychain.delete("/home/x y#1")).toBe(false);
      const argv = await Deno.readTextFile(`${path}.argv`);
      expect(argv).toContain("/home/x y#1");
      expect(argv).not.toContain("c2VjcmV0");
    });
  });
}

Deno.test("a missing tool means no keychain", async () => {
  expect(await new SecretServiceKeychain("/nonexistent/secret-tool").available()).toBe(false);
  expect(await new MacKeychain("/nonexistent/security").available()).toBe(false);
});
