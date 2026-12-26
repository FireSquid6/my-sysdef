# Preserve existing runtimes and data paths while moving unit ownership to Home Manager.
# Secrets remain in the existing local EnvironmentFile/LoadCredential files.
{ pkgs, ... }:
let
  tailnetAddress = "100.99.29.56";
in
{
  systemd.user.timers.cfbdb-backup = {
    Unit.Description = "Daily cfbdb archive backup";
    Timer = {
      OnCalendar = "*-*-* 03:00:00 America/Chicago";
      Persistent = true;
      Unit = "cfbdb-backup.service";
    };
    Install.WantedBy = [ "timers.target" ];
  };
  systemd.user.services = {
    cfbdb-backup = {
      Unit = {
        Description = "Archive cfbdb PostgreSQL backup";
        Requires = [ "postgresql.service" ];
        After = [ "postgresql.service" ];
        RequiresMountsFor = [ "/archive/postgresql/backups" ];
      };
      Service = {
        Type = "oneshot";
        ExecStart = "${import ../packages/cfbdb-backup { inherit pkgs; }}/bin/cfbdb-backup";
        UMask = "0077";
        NoNewPrivileges = true;
      };
    };
    herdr-core = {
      Unit = {
        Description = "Herdr Core terminal server";
        After = [ "network.target" ];
        X-SwitchMethod = "keep-old";
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid";
        Environment = [
          "HOME=/home/firesquid"
          "SHELL=/bin/bash"
          "PATH=/home/firesquid/.local/bin:/usr/local/bin:/usr/bin:/bin"
        ];
        ExecStart = "/home/firesquid/.local/bin/herdr-core serve";
        Restart = "on-failure";
        RestartSec = 3;
        KillMode = "process";
        UMask = "0077";
      };
      Install.WantedBy = [ "default.target" ];
    };
    nanosync-server = {
      Unit = {
        Description = "Nanosync encrypted vault server";
        After = [ "network.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/.local/share/nanosync-server";
        Environment = [ "HOME=/home/firesquid" ];
        ExecStart = "/home/firesquid/.nix-profile/bin/nanosync server run --server-dir /home/firesquid/.local/share/nanosync-server --host 127.0.0.1 --port 7337 --web-ui --external-origin https://minibox-one.trex-city.ts.net:9443 --trusted-proxy 127.0.0.1";
        Restart = "on-failure";
        RestartSec = 5;
        TimeoutStopSec = 120;
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    nanosync-notes = {
      Unit = {
        Description = "Nanosync two-way notes vault synchronization";
        Requires = [ "nanosync-server.service" ];
        After = [ "nanosync-server.service" "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/notes";
        Environment = [ "HOME=/home/firesquid" ];
        ExecStart = "/home/firesquid/.nix-profile/bin/nanosync client sync --watch --client-dir /home/firesquid/.local/share/nanosync-documents --path /home/firesquid/notes --non-interactive";
        Restart = "always";
        RestartSec = 5;
        TimeoutStopSec = 120;
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    nanosync-documents = {
      Unit = {
        Description = "Nanosync two-way documents vault synchronization";
        Requires = [ "nanosync-server.service" ];
        After = [ "nanosync-server.service" "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/documents";
        Environment = [ "HOME=/home/firesquid" ];
        ExecStart = "/home/firesquid/.nix-profile/bin/nanosync client sync --watch --client-dir /home/firesquid/.local/share/nanosync-documents --path /home/firesquid/documents --non-interactive";
        Restart = "always";
        RestartSec = 5;
        TimeoutStopSec = 120;
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    noteview = {
      Unit = {
        Description = "Noteview Markdown Server";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/notes";
        Environment = [ "HOME=/home/firesquid" ];
        ExecStart = "/home/firesquid/.local/bin/noteview serve --directory /home/firesquid/notes --watch";
        Restart = "always";
        RestartSec = 5;
        StandardOutput = "journal";
        StandardError = "journal";
      };
      Install.WantedBy = [ "default.target" ];
    };
    postgresql = {
      Unit = {
        Description = "PostgreSQL 18 database server (user-owned, multi-database)";
        After = [ "local-fs.target" ];
        RequiresMountsFor = [ "/archive/postgresql" ];
      };
      Service = {
        Type = "notify";
        Environment = [ "LD_LIBRARY_PATH=/archive/postgresql/runtime/usr/lib/x86_64-linux-gnu" ];
        ExecStartPre = "/usr/bin/timeout 80 /bin/sh -c 'until /usr/bin/ip -4 -o addr show | /usr/bin/grep -qF \" ${tailnetAddress}/\"; do /usr/bin/sleep 1; done'";
        ExecStart = "/archive/postgresql/runtime/usr/lib/postgresql/18/bin/postgres -D /archive/postgresql/data -c listen_addresses=127.0.0.1,${tailnetAddress} -c port=5432 -c unix_socket_directories=/archive/postgresql/socket";
        ExecReload = "/bin/kill -HUP $MAINPID";
        KillMode = "mixed";
        TimeoutStopSec = 120;
        Restart = "on-failure";
        RestartSec = 3;
        UMask = "0077";
        NoNewPrivileges = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    simplex-chat = {
      Unit = {
        Description = "SimpleX Chat daemon for Hermes Agent";
        Documentation = [ "https://simplex.chat/docs/cli.html" ];
        Wants = [ "network-online.target" ];
        After = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        Environment = [ "HOME=/home/firesquid" ];
        WorkingDirectory = "/home/firesquid";
        ExecStart = "/home/firesquid/.local/bin/simplex-chat --database /home/firesquid/.simplex/simplex_v1 --user-display-name Hermes --yes-migrate --chat-server-port 5225";
        Restart = "on-failure";
        RestartSec = 5;
        TimeoutStopSec = 30;
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    webfs = {
      Unit = {
        Description = "Web FS password-protected home file manager";
        After = [ "network.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid";
        ExecStart = "/home/firesquid/.local/lib/webfs/webfs --config /home/firesquid/.config/webfs/config.yaml";
        LoadCredential = [ "password.hash:/home/firesquid/.config/webfs/password.hash" ];
        Restart = "on-failure";
        RestartSec = "5s";
        NoNewPrivileges = true;
        UMask = "0077";
      };
      Install.WantedBy = [ "default.target" ];
    };
    wttr-in = {
      Unit = {
        Description = "Self-hosted wttr.in weather service";
        Wants = [ "network-online.target" ];
        After = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/.local/state/wttr.in";
        Environment = [ "HOME=/home/firesquid" ];
        ExecStart = "/home/firesquid/.local/bin/wttr-in srv /home/firesquid/.config/wttr.in/config.yaml";
        Restart = "on-failure";
        RestartSec = 5;
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
        UMask = "0077";
      };
      Install.WantedBy = [ "default.target" ];
    };
    service-display = {
      Unit = {
        Description = "Curated application dashboard";
        After = [ "network.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/source/service-display";
        ExecStart = "/home/firesquid/source/service-display/bin/service-display -listen=:4321 -refresh=1m -config=/home/firesquid/source/service-display/apps.json";
        Restart = "on-failure";
        RestartSec = "5s";
        NoNewPrivileges = true;
        UMask = "0077";
      };
      Install.WantedBy = [ "default.target" ];
    };
    hermes-dashboard = {
      Unit = {
        Description = "Hermes Agent Web Dashboard";
        Documentation = [ "https://hermes-agent.nousresearch.com/docs/user-guide/features/web-dashboard" ];
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid";
        Environment = [ "HOME=/home/firesquid" "HERMES_HOME=/home/firesquid/.hermes" ];
        EnvironmentFile = "/home/firesquid/.hermes/.env";
        ExecStart = "/home/firesquid/.hermes/hermes-agent/venv/bin/python -m hermes_cli.main dashboard --host ${tailnetAddress} --port 9119 --no-open";
        Restart = "always";
        RestartSec = 5;
        TimeoutStopSec = 20;
        KillSignal = "SIGINT";
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
      };
      Install.WantedBy = [ "default.target" ];
    };
    hermes-gateway = {
      Unit = {
        Description = "Hermes Agent Gateway - Messaging Platform Integration";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
        StartLimitIntervalSec = 0;
      };
      Service = {
        Type = "simple";
        ExecStart = ''"/home/firesquid/.hermes/hermes-agent/.hermes/bin/hermes" "gateway" "run"'';
        WorkingDirectory = "/home/firesquid/.hermes";
        Environment = [
          "PATH=/home/firesquid/.hermes/hermes-agent/node_modules/.bin:/home/firesquid/.hermes/tools/node-26.12.1-linux-x64/bin:/home/firesquid/.hermes/tools/npm-12.0.2-linux-x64/bin:/home/firesquid/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
          "HERMES_HOME=/home/firesquid/.hermes"
          "HERMES_SUPERVISED_CHILD=1"
        ];
        Restart = "always";
        RestartSec = 5;
        RestartForceExitStatus = 75;
        SuccessExitStatus = 75;
        RestartPreventExitStatus = 78;
        KillMode = "mixed";
        KillSignal = "SIGTERM";
        ExecReload = "/bin/kill -USR1 $MAINPID";
        ExecStop = ''-"/home/firesquid/.hermes/hermes-agent/.hermes/bin/hermes" "--run-module" "gateway.systemd_stop_mark"'';
        ExecStopPost = ''-"/home/firesquid/.hermes/hermes-agent/.hermes/bin/hermes" "--run-module" "gateway.cgroup_cleanup"'';
        TimeoutStopSec = 70;
        StandardOutput = "journal";
        StandardError = "journal";
      };
      Install.WantedBy = [ "default.target" ];
    };
    openchamber = {
      Unit = {
        Description = "OpenChamber web server";
        After = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        EnvironmentFile = "-/home/firesquid/.config/openchamber/startup.env";
        ExecStart = ''"/usr/bin/node" "/home/firesquid/.bun/install/global/node_modules/@openchamber/web/bin/cli.js" "serve" "--foreground" "--port" "3000" "--host" "${tailnetAddress}"'';
        WorkingDirectory = "/home/firesquid";
        Restart = "always";
        RestartSec = 5;
      };
      Install.WantedBy = [ "default.target" ];
    };
    notes-assistant = {
      Unit = {
        Description = "Notes Assistant";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "/home/firesquid/notes-assistant";
        Environment = [ "HOME=/home/firesquid" "PATH=/home/firesquid/.local/bin:/usr/local/bin:/usr/bin:/bin" ];
        ExecStart = "/home/firesquid/notes-assistant/start-notes-assistant.sh";
        Restart = "always";
        RestartSec = 5;
        StandardOutput = "journal";
        StandardError = "journal";
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
