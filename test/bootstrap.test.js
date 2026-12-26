// Runs bootstrap.sh and verify.sh for real, but closed off: the PATH holds only the stubs below and a few harmless
// tools, and /etc, /usr/bin and /dev/tty in the scripts are replaced by paths in a temporary folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO = join(import.meta.dirname, '..');
const BASH = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
const TOOLS = ['awk', 'bash', 'cat', 'chmod', 'cp', 'cut', 'dirname', 'env', 'grep', 'head', 'install', 'mkdir', 'rm', 'sed', 'test'];

// Every stub first writes its name and arguments to $T/calls.
const STUBS = {
    'id': `case "$*" in
        -u) echo 0 ;;
        "-u root") echo 0 ;;
        "-u pi"|"-u anna") echo 1000 ;;
        "-gn "*) echo music ;;
        "-nG "*) echo audio plugdev ;;
        *) exit 1 ;; esac`,
    'getent': 'echo "$2:x:1000:1000::$T/home/$2:/bin/bash"',
    'dpkg': 'case "$1" in --print-architecture) echo "$ARCH" ;; *) [ -n "${LIBNODE_DEV:-}" ] ;; esac',
    'sudo': 'shift 3; exec "$@"',        // sudo -u USER -H command...
    'apt-cache': 'echo "  Candidate: $CANDIDATE"',
    'apt-get': `case " $* " in *" install "*" nodejs "*)
        v=$CANDIDATE; [ -f "$T/etc/apt/sources.list.d/nodesource.sources" ] && v=22.24.0-1nodesource1
        printf '#!%s\\ncase "$1" in -p) echo %s ;; *) echo v%s ;; esac\\n' "$BASH_PATH" "\${v%%.*}" "$v" > "$T/usr/bin/node"
        printf '#!%s\\necho "npm $*" >> "$T/calls"\\n' "$BASH_PATH" > "$T/usr/bin/npm"
        chmod +x "$T/usr/bin/node" "$T/usr/bin/npm" ;; esac`,
    'curl': 'while [ $# -gt 0 ]; do [ "$1" = -o ] && echo KEY > "$2"; shift; done; exit 0',
    'git': `for last; do :; done
        case " $* " in *" clone "*) ;; *) exit 0 ;; esac
        case "$*" in
            *midirouter.git*) mkdir -p "$last/.git"; cp "$T/repo/"* "$last/" ;;
            *git@github.com*) n=$(($(cat "$T/tries" 2>/dev/null || echo 0) + 1)); echo $n > "$T/tries"
                [ $n -ge "\${KEY_WORKS_AT:-99}" ] || exit 128; mkdir -p "$last/.git"; cp "$T/mcpi/"* "$last/" ;;
            *) [ -n "\${MCPI_PUBLIC:-}" ] || exit 128; mkdir -p "$last/.git"; cp "$T/mcpi/"* "$last/" ;;
        esac`,
    'ssh-keygen': 'for last; do :; done; echo SECRET > "$last"; echo "ssh-ed25519 PUBLIC" > "$last.pub"',
    'systemctl': 'case "$1 $*" in "is-enabled "*mcpi.service*) [ -n "${MCPI_ENABLED:-}" ] ;; esac',
    'hostname': 'echo testpi',
    ...Object.fromEntries(['usermod', 'chown', 'rfkill', 'sleep', 'reboot'].map(name => [name, 'exit 0'])),
};

function script(path, body) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!${BASH}\n${body}\n`);
    chmodSync(path, 0o755);
}

function machine(t) {
    const T = mkdtempSync(join(tmpdir(), 'bootstrap-test-'));
    t.after(() => rmSync(T, { recursive: true, force: true }));
    for (const dir of ['bin', 'usr/bin', 'etc/modprobe.d', 'etc/systemd/system', 'etc/apt/sources.list.d', 'home/pi', 'home/anna', 'repo', 'mcpi'])
        mkdirSync(join(T, dir), { recursive: true });
    for (const tool of TOOLS) symlinkSync(execFileSync(BASH, ['-c', `type -P ${tool}`], { encoding: 'utf8' }).trim(), join(T, 'bin', tool));
    for (const [name, body] of Object.entries(STUBS)) script(join(T, 'bin', name), `echo "${name} $*" >> "$T/calls"\n${body}`);
    writeFileSync(join(T, 'etc/os-release'), 'ID=debian\nVERSION_ID="13"\n');
    writeFileSync(join(T, 'repo/midirouter.service'), readFileSync(join(REPO, 'midirouter.service')));
    for (const name of ['setup-shutdown-permissions.sh', 'setup-hats.sh']) script(join(T, 'repo', name), 'exit 0');
    writeFileSync(join(T, 'mcpi/main.py'), '');
    script(join(T, 'mcpi/restore-venv.sh'), 'echo "restore-venv" >> "$T/calls"; exit "${VENV_EXIT:-0}"');
    script(join(T, 'mcpi/install-system-service.sh'), 'echo "install-service $MCPI_USER" >> "$T/calls"');
    const text = readFileSync(join(REPO, 'bootstrap.sh'), 'utf8')
        .replaceAll('/etc/', `${T}/etc/`).replaceAll('/usr/bin/', `${T}/usr/bin/`)
        .replaceAll('/dev/tty', `${T}/tty`);
    writeFileSync(join(T, 'bootstrap.sh'), text);
    return {
        T,
        file: path => readFileSync(join(T, path), 'utf8'),
        run(env = {}) {
            writeFileSync(join(T, 'calls'), '');
            const result = spawnSync(BASH, [join(T, 'bootstrap.sh')], {
                encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
                env: { PATH: join(T, 'bin'), T, BASH_PATH: BASH, ARCH: 'arm64', CANDIDATE: '20.19.2+dfsg-1', SUDO_USER: 'pi', ...env },
            });
            const calls = readFileSync(join(T, 'calls'), 'utf8').split('\n').filter(Boolean);
            return { status: result.status, out: result.stdout + result.stderr, calls, called: start => calls.some(call => call.startsWith(start)) };
        },
    };
}

test('bootstrap.sh and verify.sh are valid bash', () => {
    for (const name of ['bootstrap.sh', 'verify.sh']) execFileSync(BASH, ['-n', join(REPO, name)]);
});

test('a Debian 13 Pi: Node from Debian, the router started, no mcpi, a reboot', t => {
    const m = machine(t);
    const r = m.run();
    assert.equal(r.status, 0, r.out);
    assert.ok(r.calls.some(call => /^apt-get install .*nodejs npm$/.test(call)));
    assert.ok(!existsSync(join(m.T, 'etc/apt/sources.list.d/nodesource.sources')));
    assert.ok(r.called('npm install') && r.called('systemctl restart midirouter.service') && r.called('reboot'));
    assert.ok(!r.calls.some(call => call.includes('mcpi')));
});

test('the user: MIDIR_USER, else who called sudo, else pi; never root or an unknown one', t => {
    const m = machine(t);
    const unitUser = env => { const r = m.run(env); assert.equal(r.status, 0, r.out); return m.file('etc/systemd/system/midirouter.service').match(/^User=(.*)$/m)[1]; };
    assert.equal(unitUser({ SUDO_USER: 'anna' }), 'anna');
    assert.equal(unitUser({ SUDO_USER: 'anna', MIDIR_USER: 'pi' }), 'pi');
    assert.equal(unitUser({ SUDO_USER: 'root' }), 'pi');
    assert.equal(unitUser({ SUDO_USER: '' }), 'pi');
    for (const [name, message] of [['root', /must not run as root/], ['nobody-here', /there is no user 'nobody-here'/]]) {
        const r = m.run({ MIDIR_USER: name });
        assert.equal(r.status, 1);
        assert.match(r.out, message);
    }
});

test('a 32-bit or too old system is refused before anything is changed; a PC only gets a warning', t => {
    const m = machine(t);
    for (const [env, release, message] of [
        [{ ARCH: 'armhf' }, '13', /Raspberry Pi OS Lite \(64-bit\)/],
        [{ ARCH: 'i386' }, '13', /64-bit/],
        [{}, '11', /Debian 11 is too old/],
    ]) {
        writeFileSync(join(m.T, 'etc/os-release'), `ID=debian\nVERSION_ID="${release}"\n`);
        const r = m.run({ WIFI_SSID: 'home', ...env });
        assert.equal(r.status, 1);
        assert.match(r.out, message);
        assert.deepEqual(r.calls.filter(call => !/^(id|getent|dpkg) /.test(call)), []);
    }
    writeFileSync(join(m.T, 'etc/os-release'), 'ID=debian\nVERSION_ID="12"\n');
    const pc = m.run({ ARCH: 'amd64' });
    assert.equal(pc.status, 0, pc.out);
    assert.match(pc.out, /not a Raspberry Pi/);
});

test('Debian 12 with Node 18: Node 22 comes from NodeSource, and a second run keeps it', t => {
    const m = machine(t);
    const r = m.run({ CANDIDATE: '18.20.4+dfsg-1~deb12u1', LIBNODE_DEV: '1' });
    assert.equal(r.status, 0, r.out);
    const source = m.file('etc/apt/sources.list.d/nodesource.sources');
    assert.match(source, /node_22\.x/);
    assert.match(source, /^Architectures: arm64$/m);
    assert.equal(m.file(source.match(/^Signed-By: (.*)$/m)[1].slice(m.T.length + 1)), 'KEY\n');
    const nodeInstalls = r.calls.filter(call => /^apt-get install .*nodejs/.test(call));
    assert.equal(nodeInstalls.length, 1);
    assert.match(nodeInstalls[0], /nodejs$/, 'without the npm package, which conflicts');
    assert.ok(r.calls.indexOf('apt-get remove -y libnode-dev') < r.calls.indexOf(nodeInstalls[0]) && r.called('apt-get remove -y libnode-dev'));
    assert.ok(!m.run({ CANDIDATE: '22.24.0-1nodesource1' }).calls.some(call => /^apt-get install .*nodejs/.test(call)));

    // Stopped after the repository was added: still without the npm package.
    rmSync(join(m.T, 'usr/bin/node'));
    assert.ok(m.run({ CANDIDATE: '22.24.0-1nodesource1' }).calls.some(call => /^apt-get install .*nodejs$/.test(call)));
});

test('mcpi is installed before the router starts, without its always-on service', t => {
    const m = machine(t);
    const r = m.run({ MCPI: '1', MCPI_PUBLIC: '1', MCPI_ENABLED: '1' });
    assert.equal(r.status, 0, r.out);
    const venv = r.calls.indexOf('restore-venv');
    assert.ok(venv > 0 && venv < r.calls.indexOf('systemctl restart midirouter.service'));
    assert.ok(!r.called('install-service') && !r.called('ssh-keygen'));
    assert.ok(r.called('systemctl disable --now mcpi.service'), 'an earlier service is switched off');
    assert.match(r.out, /mcpi\.service disabled/);
    const rotate = m.file('etc/logrotate.d/mcpi');
    assert.ok(rotate.startsWith(`"${m.T}/home/pi/myprojects/mcpi/logs/mcpi.log" {`));
    assert.match(rotate, /^ {4}su pi music$/m);
    assert.ok(r.called('reboot'));
});

test('MCPI_SERVICE=1 installs the service for the chosen user, after the router', t => {
    const r = machine(t).run({ MCPI: '1', MCPI_PUBLIC: '1', MCPI_ENABLED: '1', MCPI_SERVICE: '1', SUDO_USER: 'anna' });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.calls.indexOf('install-service anna') > r.calls.indexOf('systemctl restart midirouter.service'));
    assert.ok(!r.called('systemctl disable --now mcpi.service'));
});

test('no access to mcpi and no terminal: the key is shown at the end, the router runs, no reboot', t => {
    const m = machine(t);
    const r = m.run({ MCPI: '1', MCPI_SERVICE: '1' });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.called('systemctl restart midirouter.service') && !r.called('reboot') && !r.called('install-service'));
    const end = r.out.slice(r.out.indexOf('mcpi is NOT ready'));
    assert.match(end, /github\.com\/ivaneser\/mcpi\/settings\/keys/);
    assert.match(end, /ssh-ed25519 PUBLIC/);
    assert.ok(end.includes(`sudo MCPI=1 MCPI_SERVICE=1 bash ${m.T}/home/pi/myprojects/midirouter/bootstrap.sh`));
    assert.doesNotMatch(r.out, /SECRET/);

    // The key was added meanwhile: the next run uses it, without a question.
    const again = m.run({ MCPI: '1', KEY_WORKS_AT: '1' });
    assert.ok(again.called('restore-venv') && !again.called('ssh-keygen') && again.called('reboot'));
    assert.doesNotMatch(again.out, /Press Enter/);
    assert.ok(again.calls.some(call => /^git clone -c core\.sshCommand=ssh -i .*mcpi_deploy.*IdentitiesOnly=yes.*accept-new git@github\.com:ivaneser\/mcpi\.git/.test(call)));
});

test('with a terminal: Enter tries the key again, s goes on without mcpi, and it gives up after three tries', t => {
    const enter = machine(t);
    writeFileSync(join(enter.T, 'tty'), '\n');
    const works = enter.run({ MCPI: '1', KEY_WORKS_AT: '2' });
    assert.ok(works.called('restore-venv') && works.called('reboot'), works.out);

    for (const [answer, tries] of [['\n', 3], ['s\n', 0]]) {
        const m = machine(t);
        writeFileSync(join(m.T, 'tty'), answer);
        const r = m.run({ MCPI: '1' });
        assert.equal(r.calls.filter(call => /^git .*git@github/.test(call)).length, tries);
        assert.ok(r.called('systemctl restart midirouter.service') && !r.called('reboot'));
    }
});

test('another repository address gets no deploy key; failing Python modules do not stop the router', t => {
    const other = machine(t).run({ MCPI: '1', MCPI_REPO_URL: 'https://example.org/mcpi.git' });
    assert.ok(!other.called('ssh-keygen') && other.called('systemctl restart midirouter.service'));
    const broken = machine(t).run({ MCPI: '1', MCPI_PUBLIC: '1', VENV_EXIT: '1' });
    assert.equal(broken.status, 0);
    assert.ok(broken.called('systemctl restart midirouter.service') && !broken.called('reboot'));
    assert.match(broken.out, /mcpi is NOT ready: its Python modules/);
});

test('verify.sh: an mcpi that is installed but not running is fine, a broken one is a warning', t => {
    const T = mkdtempSync(join(tmpdir(), 'verify-test-'));
    t.after(() => rmSync(T, { recursive: true, force: true }));
    mkdirSync(join(T, 'midirouter'));
    writeFileSync(join(T, 'midirouter/verify.sh'), readFileSync(join(REPO, 'verify.sh')));
    script(join(T, 'bin/systemctl'), 'case "$*" in *mcpi*) [ "$1" = "${SERVICE:-}" ] || [ "${SERVICE:-}" = all ] ;; *) exit 1 ;; esac');
    const mcpiLine = SERVICE => spawnSync(BASH, [join(T, 'midirouter/verify.sh')], { encoding: 'utf8', env: { ...process.env, PATH: `${T}/bin:${process.env.PATH}`, SERVICE } })
        .stdout.split('\n').find(line => /[✔✘⚠ℹ].* mcpi/.test(line));
    assert.match(mcpiLine(''), /ℹ.*not installed/);
    mkdirSync(join(T, 'mcpi'));
    writeFileSync(join(T, 'mcpi/main.py'), '');
    assert.match(mcpiLine(''), /⚠.*bash .*\/mcpi\/restore-venv\.sh/);
    script(join(T, 'mcpi/.venv/bin/python'), 'exit 1');
    assert.match(mcpiLine(''), /⚠.*missing or broken/);
    script(join(T, 'mcpi/.venv/bin/python'), '[ "$2" = "import mcp, numpy, uvicorn" ]');
    assert.match(mcpiLine(''), /✔.*installed, the router starts it on demand/);
    assert.match(mcpiLine('is-enabled'), /⚠.*mcpi\.service: enabled but NOT running/);
    assert.match(mcpiLine('all'), /✔.*mcpi\.service: running/);
});
