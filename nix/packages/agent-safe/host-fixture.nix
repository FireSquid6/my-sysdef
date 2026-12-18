# Test-only TLS instrumentation of the unchanged production SDK entry/controller.
{ pkgs, basePackage }:
pkgs.runCommand "agent-safe-host-native-fixture" { } ''
    mkdir -p "$out/bin" "$out/lib" "$out/share/agent-safe-opencode-auth"
    cp ${../../../scripts/agent-safe/host-ui/native-fixture.ts} "$out/lib/native-fixture.ts"
    printf '%s\n' 'import { installNativeFixtureFetch } from "./native-fixture.ts";' \
      'await installNativeFixtureFetch();' > "$out/lib/fixture-preload.ts"
    ${pkgs.python3}/bin/python3 - "$out" '${basePackage}' '${pkgs.bash}/bin/bash' <<'PY'
  import json
  import os
  import pathlib
  import shutil
  import sys

  output, package, shell = map(pathlib.Path, sys.argv[1:])
  options = json.loads((package / 'share/agent-safe/runtime-options.json').read_text())
  tools = json.loads(pathlib.Path(options['hostToolsPath']).read_text())
  runtime = json.loads(pathlib.Path(tools['opencodeAuthRuntime']).read_text())
  sdk = pathlib.Path(tools['opencodeAuthWorker']).parent.parent
  real_bun = runtime['bun']
  fixture_bun = str(output / 'bin/bun')
  bunfig = str(output / 'share/agent-safe-opencode-auth/bunfig.toml')
  worker = str(output / 'bin/agent-safe-opencode-auth-worker')

  (output / 'lib/opencode-auth').mkdir()
  for source in (sdk / 'lib/opencode-auth').iterdir():
      destination = output / 'lib/opencode-auth' / source.name
      if source.name == 'supervisor.py':
          shutil.copyfile(source, destination)
      else:
          os.symlink(source, destination)
  os.symlink(sdk / 'lib/linux', output / 'lib/linux')
  supervisor = output / 'lib/opencode-auth/supervisor.py'
  assert supervisor.resolve() == supervisor, 'Supervisor must select the fixture worker, not the production binary'
  assert supervisor.read_bytes() == (sdk / 'lib/opencode-auth/supervisor.py').read_bytes()
  os.symlink(runtime['bunfig'], bunfig)

  def executable(filename, command):
      filename.write_text(f'#!{shell} -p\nset -eu\ncd /\nexec {command}\n')
      filename.chmod(0o755)

  executable(output / 'bin/bun',
             f'{real_bun} --no-env-file --config={bunfig} --preload={output}/lib/fixture-preload.ts "$@"')
  executable(pathlib.Path(worker),
             f'${pkgs.coreutils}/bin/env -i HOME=/nonexistent PATH= {fixture_bun} --no-env-file --config={bunfig} {sdk}/lib/opencode-auth/entry.ts "$@"')
  os.symlink(sdk / 'bin/agent-safe-opencode-auth-fixture', output / 'bin/seed-native-opencode')

  runtime.update(bun=fixture_bun, bunfig=bunfig, workerBinary=worker,
                 bootstrap=str(output / 'lib/opencode-auth/supervisor.py'),
                 controller=str(output / 'lib/opencode-auth/controller.ts'))
  (output / 'share/agent-safe-opencode-auth/runtime.json').write_text(json.dumps(runtime))
  tools.update(opencodeAuthWorker=worker,
               opencodeAuthRuntime=str(output / 'share/agent-safe-opencode-auth/runtime.json'))
  (output / 'share/host-tools.json').write_text(json.dumps(tools))
  (output / 'share/real-runtime-options.json').write_text(json.dumps(options))
  wrapped = {**options, 'hostToolsPath': str(output / 'share/host-tools.json')}
  (output / 'share/wrapped-runtime-options.json').write_text(json.dumps(wrapped))
  (output / 'share/fixture.json').write_text(json.dumps({
      'realHostOptions': options,
      'wrappedHostOptions': wrapped,
      'fixtureBun': fixture_bun,
      'sdkSeedEntry': str(output / 'bin/seed-native-opencode'),
  }))
  PY
''
