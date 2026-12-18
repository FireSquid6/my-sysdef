# Test-only immutable tools metadata; no production or guest dependency.
{
  pkgs,
  basePackage,
  nativeFixture,
}:
pkgs.runCommand "agent-safe-github-root-fixture" { } ''
    mkdir -p "$out/share"
    ${pkgs.python3}/bin/python3 - "$out" '${basePackage}' '${nativeFixture}' <<'PY'
  import json
  import pathlib
  import sys

  output, package, fixture = map(pathlib.Path, sys.argv[1:])
  options = json.loads((package / 'share/agent-safe/runtime-options.json').read_text())
  tools = json.loads(pathlib.Path(options['hostToolsPath']).read_text())
  wrapper = fixture / 'bin/gh'
  assert wrapper.is_file() and wrapper.resolve().is_relative_to('/nix/store')
  tools['gh'] = str(wrapper)
  (output / 'share/host-tools.json').write_text(json.dumps(tools))
  options['hostToolsPath'] = str(output / 'share/host-tools.json')
  (output / 'share/runtime-options.json').write_text(json.dumps(options))
  PY
''
