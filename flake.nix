{
  description = "nostrocket - Nostrocket problem tracker, merits and rockets from the command line";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixpkgs-darwin.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
    deno2nix.url = "github:hzrd149/deno2nix";
    deno2nix.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-darwin,
      deno2nix,
    }:
    let
      inherit (nixpkgs) lib;

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      forAllSystems =
        f:
        lib.genAttrs systems (
          system:
          f system (
            import (if system == "x86_64-darwin" then nixpkgs-darwin else nixpkgs) {
              inherit system;
              overlays = [ deno2nix.overlays.default ];
            }
          )
        );

      version = (builtins.fromJSON (builtins.readFile ./deno.json)).version;

      # Only what the installed command runs, so tests and other files cannot affect the package.
      src = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./deno.json
          ./deno.lock
          ./main.ts
          ./LICENSE
          (lib.fileset.maybeMissing ./skills)
          (lib.fileset.fromSource (
            lib.cleanSourceWith {
              src = ./src;
              filter =
                path: _type:
                !lib.elem (baseNameOf path) [
                  "__tests__"
                  "testing"
                ];
            }
          ))
        ];
      };
    in
    {
      packages = forAllSystems (_system: pkgs: import ./nix/package.nix { inherit pkgs src version; });

      apps = forAllSystems (
        system: _pkgs: {
          default = {
            type = "app";
            program = "${self.packages.${system}.default}/bin/nostrocket";
            meta.description = "Run nostrocket";
          };
        }
      );

      devShells = forAllSystems (
        _system: pkgs: {
          default = pkgs.mkShell { packages = [ pkgs.deno ]; };
        }
      );

      checks = forAllSystems (
        system: pkgs:
        let
          package = self.packages.${system}.default;
        in
        {
          inherit package;

          # Builds without network, so this also proves the daemon needs nothing that was not vendored.
          daemon = pkgs.runCommand "nostrocket-daemon-check" { nativeBuildInputs = [ pkgs.jq ]; } ''
            export HOME="$TMPDIR/home"
            mkdir -p "$HOME"
            sh ${./scripts/smoke-daemon.sh} ${package}/bin/nostrocket ${version}
            touch "$out"
          '';
        }
      );
    };
}
