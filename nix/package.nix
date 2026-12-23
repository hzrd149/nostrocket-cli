{
  pkgs,
  src,
  version,
}:
let
  inherit (pkgs) lib;

  nostrocket = pkgs.buildDenoApplication {
    pname = "nostrocket";
    inherit version src;

    entrypoint = "main.ts";
    # Refresh when deno.lock or the imports reachable from main.ts change: set it to lib.fakeHash,
    # build, and copy the "got:" hash.
    denoDepsHash = "sha256-u+PxoGBnvjh6wxS+N/m0HBmz6Miw9pk9x8/qU1SPIQ4=";

    # The daemon is started as a plain `deno run main.ts`, without the wrapper's flags, so the vendored
    # dependencies have to be found through deno.json as well. "manual" uses node_modules as it is; "auto"
    # asks the npm registry about it at every daemon start.
    postPatch = ''
      ${lib.getExe pkgs.jq} '. + {
        vendor: true,
        nodeModulesDir: "manual",
        lock: { path: "./deno.lock", frozen: true }
      }' deno.json > deno.json.tmp
      mv deno.json.tmp deno.json
    '';

    runFlags = [
      "--allow-read"
      "--allow-write"
      "--allow-env"
      "--allow-net"
      "--allow-sys"
      "--allow-run"
    ];

    # `sh` and `setsid` launch the daemon; `secret-tool` reaches the Linux keychain.
    runtimeInputs = [
      pkgs.bashNonInteractive
    ]
    ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
      pkgs.libsecret
      pkgs.util-linux
    ];

    meta = {
      description = "Command line and background daemon for the Nostrocket problem tracker, merits and rockets";
      license = lib.licenses.mit;
      platforms = lib.platforms.linux ++ lib.platforms.darwin;
    };
  };
in
{
  default = nostrocket;
  inherit nostrocket;
}
