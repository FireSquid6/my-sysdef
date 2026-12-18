// Diagnostic only: trace file paths in an empty network namespace, with synthetic auth state.
export {};
const claude = process.argv[2];
if (!claude?.startsWith("/")) throw Error("Usage: bun claude-config-probe.ts ABSOLUTE_PINNED_CLAUDE");
const program = `
import json, os, pathlib, subprocess, sys, tempfile
with tempfile.TemporaryDirectory(prefix='claude-config-probe-') as temporary:
    root = pathlib.Path(temporary)
    home, config = root / 'home', root / 'config'
    home.mkdir(); config.mkdir()
    placeholder = 'sk-ant-api03-agent-safe-unusable-placeholder'
    approved = placeholder.strip()[-20:]
    (config / '.claude.json').write_text(json.dumps({'hasCompletedOnboarding':True,'autoUpdates':False,
        'bypassPermissionsModeAccepted':False,'customApiKeyResponses':{'approved':[approved]}}))
    (home / '.claude.json').write_text(json.dumps({'hasCompletedOnboarding':False,
        'customApiKeyResponses':{'rejected':[approved]}}))
    trace = root / 'trace'
    environment = {'HOME':str(home),'CLAUDE_CONFIG_DIR':str(config),'ANTHROPIC_API_KEY':placeholder,
        'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':'1','DISABLE_AUTOUPDATER':'1','TERM':'xterm-256color',
        'PATH':'/usr/bin:/bin','TMPDIR':str(root)}
    child = subprocess.run(['/usr/bin/strace','-f','-e','trace=%file','-s','1024','-o',str(trace),
        sys.argv[1],'--safe-mode','auth','status','--json'],env=environment,cwd=root,
        stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    lines = trace.read_text()
    config_path, home_path = str(config / '.claude.json'), str(home / '.claude.json')
    opened = [line for line in lines.splitlines() if 'openat(' in line]
    config_opened = any('"' + config_path + '"' in line for line in opened)
    home_opened = any('"' + home_path + '"' in line for line in opened)
    assert config_opened, 'Override global config path was not opened'
    assert not home_opened, 'HOME decoy global config unexpectedly opened'
    assert child.returncode == 0, 'Native status failed; stderr bytes ' + str(len(child.stderr))
    print(json.dumps({'exit':child.returncode,'configOverrideGlobalOpened':config_opened,
        'homeDecoyGlobalOpened':home_opened,'globalRelativePath':'.claude.json',
        'placeholderApprovalSuffix':approved,'nativeStdoutBytes':len(child.stdout),
        'nativeStderrBytes':len(child.stderr)}))
`;
const child = Bun.spawn(["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
  "--ro-bind", "/nix/store", "/nix/store", "--ro-bind", "/usr", "/usr",
  "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
  "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/home", "--dir", "/etc",
  "--chdir", "/tmp", "--clearenv", "/usr/bin/python3", "-I", "-c", program, claude], {
  env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe",
});
const [status, stdout, stderr] = await Promise.all([
  child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
]);
if (status !== 0) throw Error(`Generated Claude path probe failed: ${stderr}`);
console.log(stdout.trim());
