import { expect } from "@std/expect";
import { readCheckout, remotesIn } from "../checkout.ts";

const NO_PROJECT = {};

async function git(cwd: string, ...args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command("git", {
    args: ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
    cwd,
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).output();
  if (!success) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(stderr)}`);
}

async function temporary(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await Deno.makeTempDir();
  try {
    await run(directory);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

Deno.test("remotes are read as git reads them", () => {
  const read = (config: string) => remotesIn(config);
  expect(read('[remote "origin"]\n\turl = https://git.example/a\n\tfetch = +refs/*:refs/*\n')).toEqual([
    "git.example/a",
  ]);
  expect(read('[Remote "o"] URL=https://git.example/a ; note\n')).toEqual(["git.example/a"]);
  expect(read('[remote "o"]\r\n url = "https://git.example/a#x" # note\r\n')).toEqual(["git.example/a"]);
  expect(read('[remote "o"]\n url = https://git.example/\\\nlong\n')).toEqual(["git.example/long"]);
  expect(read('[remote "a\\"]b"]\n url = https://git.example/a\n[remote "c"]\n url = git@git.example:c\n'))
    .toEqual(["git.example/a", "git.example/c"]);
  expect(
    read('[remote "o"]\n url = https://git.example/a\n url = https://git.example/b\n url = https://git.example/a\n'),
  )
    .toEqual(["git.example/a", "git.example/b"]);
  expect(read('[remote "o"]\n url = https://git.example/a\n url =\n url = https://git.example/b\n'))
    .toEqual(["git.example/b"]);
  for (
    const config of [
      "",
      '# [remote "o"]\n# url = https://git.example/a\n',
      '[submodule "o"]\n url = https://git.example/a\n',
      '[remote "o"]\n pushurl = https://git.example/a\n',
      '[remote "o"]\n[branch "url"]\n url = https://git.example/a\n',
      '[core]\n x = "\\"\n[remote "o"]\\\n url = https://git.example/a\n',
      '[remote "o"]\n !!\n url = https://git.example/a\n',
      '[remote "o"]\n url\n',
    ]
  ) expect([config, read(config)]).toEqual([config, []]);
});

Deno.test("a repository is found from below, from a linked worktree and in a submodule", async () => {
  await temporary(async (directory) => {
    const [main, tree, part] = ["main", "tree", "part"].map((name) => `${directory}/${name}`);
    await Deno.mkdir(`${main}/a/b`, { recursive: true });
    await Deno.mkdir(part);
    expect(readCheckout(`${main}/a`, NO_PROJECT)).toEqual({ git: false, remotes: [] });
    for (const repository of [main, part]) {
      await git(repository, "init", "-q");
      await git(repository, "commit", "-q", "--allow-empty", "-m", "first");
    }
    expect(readCheckout(`${main}/a/b`, NO_PROJECT)).toEqual({ git: true, remotes: [] });
    await git(main, "remote", "add", "origin", "https://me:hunter2@git.example/main.git?k=hunter2");
    await git(main, "worktree", "add", "-q", tree);
    await git(main, "submodule", "--quiet", "add", part, "part");
    await git(`${main}/part`, "remote", "set-url", "origin", "git@git.example:part.git");
    expect(readCheckout(`${main}/a/b`, NO_PROJECT)).toEqual({ git: true, remotes: ["git.example/main"] });
    expect(readCheckout(tree, NO_PROJECT)).toEqual({ git: true, remotes: ["git.example/main"] });
    expect(readCheckout(`${main}/part`, NO_PROJECT)).toEqual({ git: true, remotes: ["git.example/part"] });
  });
});

Deno.test("nothing that a checkout configures is run, included or waited for", async () => {
  await temporary(async (directory) => {
    await git(directory, "init", "-q");
    const mark = `${directory}/ran`;
    await Deno.writeTextFile(`${directory}/more`, '[remote "more"]\n url = https://git.example/more\n');
    await Deno.writeTextFile(
      `${directory}/.git/config`,
      `[core]\n fsmonitor = touch ${mark}\n sshCommand = touch ${mark}\n pager = touch ${mark}\n` +
        `[include]\n path = ../more\n[alias]\n config = !touch ${mark}\n` +
        `[remote "a"]\n url = ext::touch ${mark}\n[remote "b"]\n url = https://git.example/b\n`,
    );
    expect(readCheckout(directory, NO_PROJECT).remotes).toEqual(["git.example/b"]);
    expect(await Deno.stat(mark).then(() => true, () => false)).toBe(false);
    await Deno.remove(`${directory}/.git/config`);
    await new Deno.Command("mkfifo", { args: [`${directory}/.git/config`] }).output();
    expect(readCheckout(directory, NO_PROJECT)).toEqual({ git: true, remotes: [] });
  });
});

Deno.test("what the project files set goes along, with the file's name and not its place", async () => {
  await temporary(async (directory) => {
    const file = `${directory}/.nostrocket.json`;
    expect(readCheckout(directory, { rocket: { value: "X", file } })).toEqual({
      project: { file: ".nostrocket.json", rocket: "X", root: undefined },
      git: false,
      remotes: [],
    });
    expect(readCheckout(directory, { profile: { value: "bot", file } }).project).toBeUndefined();
  });
});
