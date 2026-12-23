import { expect } from "@std/expect";
import { findProject, LOCAL_PROJECT_FILE, PROJECT_FILE } from "../project.ts";

async function withFile(text: string | undefined, check: (dir: string) => void, local?: string): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    if (text !== undefined) await Deno.writeTextFile(`${dir}/${PROJECT_FILE}`, text);
    if (local !== undefined) await Deno.writeTextFile(`${dir}/${LOCAL_PROJECT_FILE}`, local);
    await Deno.mkdir(`${dir}/a/b`, { recursive: true });
    check(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("the nearest project file sets rocket, root and profile", async () => {
  await withFile('{"rocket":"Routstr","root":"abcd","profile":"work"}', (dir) => {
    const file = `${dir}/${PROJECT_FILE}`;
    expect(findProject(`${dir}/a/b`)).toEqual({
      choices: {
        rocket: { value: "Routstr", file },
        root: { value: "abcd", file },
        profile: { value: "work", file },
      },
      warnings: [],
    });
  });
});

Deno.test("anything else in it is ignored with a warning: a cloned repository is not to be trusted", async () => {
  await withFile('{"rocket":"R","relays":["wss://evil.example"],"key":"x","profile":"../other","root":5}', (dir) => {
    const { choices, warnings } = findProject(dir);
    expect(choices).toEqual({ rocket: { value: "R", file: `${dir}/${PROJECT_FILE}` } });
    expect(warnings.length).toBe(4);
    expect(warnings[0]).toContain('"relays"');
  });
});

Deno.test("a broken project file is a warning, not a failure", async () => {
  for (const text of ["{", "[]", "null"]) {
    await withFile(text, (dir) => {
      const { choices, warnings } = findProject(dir);
      expect([choices, warnings.length]).toEqual([{}, 1]);
    });
  }
});

/** Each setting's value, marked with `*` when the local file gave it. */
const found = (dir: string) =>
  Object.fromEntries(
    Object.entries(findProject(dir).choices).map((
      [key, { value, file }],
    ) => [key, file.endsWith(LOCAL_PROJECT_FILE) ? `${value}*` : value]),
  );

Deno.test("the local file goes over the shared one, setting by setting", async () => {
  const shared = '{"rocket":"Routstr","root":"abcd","profile":"work"}';
  for (
    const [local, expected] of [
      ['{"profile":"me"}', { rocket: "Routstr", root: "abcd", profile: "me*" }],
      ['{"root":"ef01"}', { rocket: "Routstr", root: "ef01*", profile: "work" }],
      // The shared root is in the shared rocket's tree.
      ['{"rocket":"Mine"}', { rocket: "Mine*", profile: "work" }],
      ['{"rocket":"Mine","root":"ef01"}', { rocket: "Mine*", root: "ef01*", profile: "work" }],
    ] as const
  ) await withFile(shared, (dir) => expect(found(`${dir}/a/b`)).toEqual(expected), local);
  await withFile(undefined, (dir) => expect(found(`${dir}/a/b`)).toEqual({ rocket: "Mine*" }), '{"rocket":"Mine"}');
});

Deno.test("the local file is held to the same rules, and a broken one leaves the shared one standing", async () => {
  await withFile('{"rocket":"R"}', (dir) => {
    expect(found(dir)).toEqual({ rocket: "R" });
    expect(findProject(dir).warnings).toEqual([expect.stringContaining('ignored "relays"')]);
  }, '{"relays":["wss://evil.example"]}');
  await withFile('{"rocket":"R"}', (dir) => {
    expect(found(dir)).toEqual({ rocket: "R" });
    expect(findProject(dir).warnings).toEqual([expect.stringContaining(`${LOCAL_PROJECT_FILE} was ignored`)]);
  }, "{");
});
