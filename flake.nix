{
  description = "Desktop client and PostgreSQL server for x86_64 Linux";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      inherit (pkgs) lib;
      product = (lib.importJSON ./config/product.json).displayName;

      # Electron is not built from source: the binary release is what the app's
      # package-lock asks for (44.x), and nixpkgs' wrapped build already carries the
      # Chromium, GTK and GStreamer libraries (through RPATH and the wrapper's env).
      electron = pkgs.electron_44-bin;
      nodejs = pkgs.nodejs_24;

      common = {
        version = (lib.importJSON ./package.json).version;
        src = ./.;

        inherit nodejs;
        npmBuildScript = "build";
        npmDeps = pkgs.importNpmLock { npmRoot = ./.; };
        npmConfigHook = pkgs.importNpmLock.npmConfigHook;

        # Both targets run electron-vite and the fork's runtime boundary check.
        # Only the desktop wrapper needs the Electron binary.
        npmFlags = [ "--ignore-scripts" ];
        npmRebuildFlags = [ "--ignore-scripts" ];
        env = {
          ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
          TUCANO_TELEMETRY_SECRET = "";
        };

        nativeBuildInputs = [ pkgs.makeWrapper ];
      };

      meta = {
        homepage = "https://github.com/hdoria/popos";
        license = lib.licenses.asl20;
        platforms = [ system ];
      };

      tucano = pkgs.buildNpmPackage (common // {
        pname = "tucano";
        installPhase = ''
          runHook preInstall

          mkdir -p $out/lib/tucano/{out,build} $out/bin
          cp package.json $out/lib/tucano/
          cp -r out/main out/preload $out/lib/tucano/out/
          rm $out/lib/tucano/out/main/{server,read-document}.js
          cp -r build/icon.png build/tray.png build/sounds $out/lib/tucano/build/
          # package.json's file: dependencies (keytar and the absent Azure packages)
          # are relative symlinks from node_modules to this folder.
          cp -r vendor $out/lib/tucano/

          # Only the runtime dependencies belong in the closure. This runs offline:
          # the dependencies already are in node_modules and npm only removes the
          # development ones.
          npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund
          cp -r node_modules $out/lib/tucano/node_modules

          makeWrapper "${electron}/bin/electron" "$out/bin/tucano" \
            --add-flags "$out/lib/tucano" \
            --set-default ELECTRON_OVERRIDE_DIST_PATH "${electron}/bin" \
            --set-default ELECTRON_SKIP_BINARY_DOWNLOAD "1"

          runHook postInstall
        '';

        meta = meta // {
          description = "${product} desktop client for paired servers";
          mainProgram = "tucano";
        };
      });

      tucano-server = pkgs.buildNpmPackage (common // {
        pname = "tucano-server";
        # Match the Docker image. The server loads the worker, web client,
        # manifest and SQL migrations relative to its entry point.
        installPhase = ''
          runHook preInstall

          mkdir -p $out/lib/tucano/{out,db} $out/bin
          cp package.json $out/lib/tucano/
          cp -r config $out/lib/tucano/
          cp -r db/migrations $out/lib/tucano/db/
          cp -r out/main out/renderer $out/lib/tucano/out/
          rm $out/lib/tucano/out/main/index.js
          makeWrapper "${nodejs}/bin/node" "$out/bin/tucano-server" \
            --add-flags "$out/lib/tucano/out/main/server.js" \
            --set-default NODE_ENV production

          runHook postInstall
        '';

        meta = meta // {
          description = "${product} server for one PostgreSQL installation";
          mainProgram = "tucano-server";
        };
      });
    in
    {
      packages.${system} = {
        inherit tucano tucano-server;
        default = tucano;
      };

      apps.${system}.default = {
        type = "app";
        program = lib.getExe tucano;
        meta.description = tucano.meta.description;
      };

      apps.${system}.tucano-server = {
        type = "app";
        program = lib.getExe tucano-server;
        meta.description = tucano-server.meta.description;
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [
          nodejs

          # The app's Electron. electron-vite reads ELECTRON_EXEC_PATH; the
          # node_modules/electron shim (used by Playwright and `npx electron`)
          # reads ELECTRON_OVERRIDE_DIST_PATH. Both point at nixpkgs' Electron.
          electron

          # Optional server helper and development checks.
          pkgs.go
          pkgs.python3
          pkgs.glib.bin

          pkgs.curl
          pkgs.git
          pkgs.xvfb-run
        ];

        env = {
          ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
          ELECTRON_EXEC_PATH = "${electron}/bin/electron";
          ELECTRON_OVERRIDE_DIST_PATH = "${electron}/bin";
        };

        shellHook = ''
          if [ ! -d node_modules ]; then
            echo
            echo "Run npm ci --ignore-scripts to install the development dependencies."
            echo
          fi
        '';
      };

      formatter.${system} = pkgs.nixfmt;
    };
}
