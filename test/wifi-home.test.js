import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = join(import.meta.dirname, '..', 'wifi-ap');

// The scripts run in a folder of their own, with stand-ins for every program that touches the network.
function setup(t, { home = true, ap = 'on', state = 'COMPLETED', freq = 5220, address = '192.168.1.77/24', dhcp = 0, addInterface = 0, apFails = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'wifi-'));
    t.after(() => rmSync(root, { recursive: true }));
    for (const dir of ['bin', 'run', 'ap/etc', 'etc', 'var']) mkdirSync(join(root, dir), { recursive: true });
    const log = join(root, 'log');
    // One program under all the names: macOS checks every new one at its first start, which takes long.
    const program = join(root, 'stub');
    const bodies = [];
    const stub = (name, body = '') => { bodies.push(`${name}) ${body}\n;;`); symlinkSync(program, join(root, 'bin', name)); };
    for (const name of ['systemctl', 'pkill', 'nmcli', 'dnsmasq', 'chown', 'id', 'sleep']) stub(name);
    stub('pidof', ap === 'off' ? 'exit 1' : 'echo 1');
    stub('iwconfig', 'echo \'ESSID:"midirouter"\'');
    stub('iptables', 'case "$*" in *" -D "*) exit 1;; esac');
    stub('ip', `case "$*" in *"addr show"*) echo "2: wlan0 inet ${address} brd";; "link show"*) echo UP;; esac`);
    stub('iw', `case "$*" in *"interface add"*) exit ${addInterface};; *" info"*) echo "	channel $(sed -n 's/^channel=//p' "${root}/run/midirouter-hostapd-home.conf") (5 MHz)";; esac`);
    stub('wpa_supplicant', `echo 999999 > "${root}/run/midirouter-wpa.pid"`);
    stub('wpa_cli', `case "$*" in *status*) printf 'freq=${freq}\\nwpa_state=${state}\\n';; esac`);
    stub('systemd-run');
    stub('wpa_passphrase', `read -r p; printf 'network={\\n\\tssid="x"\\n\\t#psk="%s"\\n\\tpsk=${'ab'.repeat(32)}\\n}\\n' "$p"`);
    stub('dhcpcd', `case "$*" in *-t*) exit ${dhcp};; esac`);
    stub('hostapd', apFails ? 'case "$*" in *hostapd-home*) exit 1;; esac' : '');
    writeFileSync(program, `#!/bin/bash\necho "\${0##*/} $*" >> "${log}"\ncase "\${0##*/}" in\n${bodies.join('\n')}\nesac\n`);
    chmodSync(program, 0o755);
    for (const name of ['start-ap.sh', 'stop-ap.sh', 'home-lib.sh', 'home-wifi.sh', 'etc/hostapd.conf', 'etc/dnsmasq.conf']) {
        const text = readFileSync(join(source, name), 'utf8').replaceAll('/run/', `${root}/run/`).replaceAll(':-/run}', `:-${root}/run}`)
            .replaceAll('/etc/midirouter', `${root}/etc`).replaceAll('/proc/sys', `${root}/var`).replaceAll('/var/l', `${root}/var/l`)
            .replaceAll('"$EUID" -ne 0', '1 = 2').replaceAll('"$EUID" -eq 0', '1 = 1');
        writeFileSync(join(root, 'ap', name), text);
    }
    mkdirSync(join(root, 'var/net/ipv4'), { recursive: true });
    mkdirSync(join(root, 'var/lib/misc'), { recursive: true });
    if (home) writeFileSync(join(root, 'etc/home-wifi.conf'), `network={\n    ssid=686f6d65\n    freq_list=5180\n}\n${ap === 'off' ? '#ap=off\n' : ''}`);
    const run = (script, args = [], input = '') => {
        writeFileSync(log, '');
        const result = spawnSync('bash', [join(root, 'ap', script), ...args], { input, encoding: 'utf8', env: { ...process.env, HOME_WATCH_SECONDS: '0', PATH: `${join(root, 'bin')}:${process.env.PATH}` } });
        return { ...result, log: readFileSync(log, 'utf8') };
    };
    const read = name => readFileSync(join(root, 'run', name), 'utf8');
    return { root, run, read };
}

test('without a home network the access point is on wlan0, and nothing is joined', t => {
    const { run, read } = setup(t, { home: false });
    const { status, stderr, log } = run('start-ap.sh');
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(log, /^wpa_supplicant|interface add/m);
    assert.match(log, /^hostapd \S*ap\/etc\/hostapd\.conf -B/m);
    assert.match(log, /-A PREROUTING -i wlan0 -s/);
    assert.match(read('midirouter-dnsmasq.conf'), /^interface=wlan0$/m);
    assert.equal(read('midirouter-ap-interface').trim(), 'wlan0');
});

test('the home network is joined first, and the access point goes next to it on its channel', t => {
    const { root, run, read } = setup(t);
    const { status, stdout, stderr, log } = run('start-ap.sh');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Joined on channel 44, address 192\.168\.1\.77/);
    assert.match(stdout, /work together/);
    assert.ok(log.indexOf('dhcpcd -q') < log.indexOf('interface add uap0 type __ap'));
    assert.match(log, /set_network 0 freq_list 5220/);
    assert.match(read('midirouter-hostapd-home.conf'), /^interface=uap0$/m);
    assert.match(read('midirouter-hostapd-home.conf'), /^channel=44$/m);
    assert.match(read('midirouter-dnsmasq.conf'), /^interface=uap0$/m);
    assert.match(log, /-A PREROUTING -i uap0 -s/);
    assert.doesNotMatch(log, /-A PREROUTING -i wlan0/);
    assert.doesNotMatch(log, /addr add 10\.0\.0\.1\/24 dev wlan0|wlan0 set type __ap/);
    for (const dev of ['wlan0', 'uap0']) assert.match(log, new RegExp(`-I FORWARD 1 -i ${dev} -j DROP`));
    assert.equal(read('midirouter-home-state'), 'state=joined\nap=on\nssid=686f6d65\nchannel=44\nmessage=\n');
    assert.match(read('midirouter-wpa.conf'), /freq_list=5180 5200 5220 5240\nnetwork=\{\n    freq_list=5180 5200 5220 5240\n/);

    const stopped = run('stop-ap.sh');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.log, /iw dev uap0 del/);
    assert.match(stopped.log, /dhcpcd -x wlan0/);
    assert.equal(existsSync(join(root, 'run/midirouter-ap-interface')), false);
    assert.equal(existsSync(join(root, 'run/midirouter-wpa.conf')), false);
});

for (const [what, options, message] of [
    ['is not around', { state: 'SCANNING' }, /not around/],
    ['refuses the password', { state: '4WAY_HANDSHAKE' }, /wrong password/],
    ['is on a radar channel', { freq: 5260 }, /unexpected frequency/],
    ['gives no address', { dhcp: 1 }, /gave no address/],
    ['uses the addresses of the access point', { address: '10.0.0.33/24' }, /uses 10\.0\.0\.x/],
    ['leaves no second interface', { addInterface: 1 }, /no second Wi-Fi interface/],
    ['does not go with the access point', { apFails: true }, /do not work together/],
]) {
    test(`a home network that ${what}: the access point alone, as before`, t => {
        const { run, read } = setup(t, options);
        const { status, stdout, stderr, log } = run('start-ap.sh');
        assert.equal(status, 0, stderr);
        assert.match(stdout + stderr, message);
        assert.match(read('midirouter-home-state'), /^state=failed\nap=on\nssid=686f6d65\nchannel=\d*\nmessage=\w.+\n$/);
        assert.match(log, /^hostapd \S*ap\/etc\/hostapd\.conf -B/m);
        assert.match(log, /addr add 10\.0\.0\.1\/24 dev wlan0/);
        assert.match(log, /iw dev uap0 del/);
        assert.match(read('midirouter-dnsmasq.conf'), /^interface=wlan0$/m);
        assert.equal(read('midirouter-ap-interface').trim(), 'wlan0');
    });
}

test('home-wifi.sh: a trial that goes back by itself, kept on request, and the password is not stored', t => {
    const { root, run } = setup(t, { home: false });
    const trial = join(root, 'run/midirouter-home-trial.conf');
    const kept = join(root, 'etc/home-wifi.conf');
    assert.notEqual(run('home-wifi.sh', ['keep']).status, 0, 'nothing to keep');
    assert.notEqual(run('home-wifi.sh', ['set'], 'Home\nshort\n').status, 0);
    const set = run('home-wifi.sh', ['set'], 'Дом "1"\nsecret pass\n');
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.log, /systemd-run .*--on-active=300 \S*home-wifi\.sh end-trial/);
    assert.match(set.log, /systemd-run .*restart midirouter-ap\.service/);
    const text = readFileSync(trial, 'utf8');
    assert.match(text, new RegExp(`ssid=${Buffer.from('Дом "1"').toString('hex')}\n`));
    assert.match(text, new RegExp(`\n    psk=${'ab'.repeat(32)}\n`));
    assert.doesNotMatch(text + set.stdout + set.log, /secret/);
    assert.equal(statSync(trial).mode & 0o777, 0o600);
    assert.equal(existsSync(kept), false, 'a power cycle ends the trial');
    assert.match(run('start-ap.sh').stdout, /work together/);

    assert.equal(run('home-wifi.sh', ['keep']).status, 0);
    assert.equal(readFileSync(kept, 'utf8'), text);
    assert.equal(statSync(kept).mode & 0o777, 0o600);
    assert.equal(existsSync(trial), false);

    run('home-wifi.sh', ['set'], 'Other\nanother pass\n');
    assert.equal(run('home-wifi.sh', ['end-trial']).status, 0);
    assert.equal(existsSync(trial), false);
    assert.equal(readFileSync(kept, 'utf8'), text, 'the end of a trial leaves the one that was kept');
    assert.equal(run('home-wifi.sh', ['off']).status, 0);
    assert.equal(existsSync(kept), false);
});

test('only the home network: any channel, no access point, and stopping it works too', t => {
    const { root, run, read } = setup(t, { ap: 'off', freq: 2437, state: 'COMPLETED' });
    // The watch ends when the home network is gone: here right after the start.
    const cli = join(root, 'stub');
    writeFileSync(cli, readFileSync(cli, 'utf8').replace(/wpa_cli\) .*/, `wpa_cli) n=$(cat "${root}/n" 2>/dev/null || echo 0); echo $((n+1)) > "${root}/n"; [ $n -lt 4 ] && s=COMPLETED || s=SCANNING; case "$*" in *status*) printf 'freq=2437\\nwpa_state=%s\\n' $s;; esac`));
    const { status, stdout, stderr, log } = run('start-ap.sh');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Joined on channel 6, address 192\.168\.1\.77; no access point/);
    assert.match(read('midirouter-home-state'), /^state=joined\nap=off\n/);
    assert.doesNotMatch(read('midirouter-wpa.conf'), /freq_list/);
    assert.doesNotMatch(log, /^hostapd|^dnsmasq|interface add|10\.0\.0\.1/m);
    assert.match(stdout, /The home Wi-Fi is gone/);
    assert.match(log, /systemctl --no-block restart midirouter-ap\.service/);
    const stopped = run('stop-ap.sh');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.log, /dhcpcd -x wlan0/);
});

test('only the home network, and it is not there: the access point starts all the same', t => {
    const { run, read } = setup(t, { ap: 'off', state: 'SCANNING' });
    const { status, stderr, log } = run('start-ap.sh');
    assert.equal(status, 1, 'pidof finds nothing in this test');
    assert.match(log, /addr add 10\.0\.0\.1\/24 dev wlan0/);
    assert.match(log, /^dnsmasq/m);
    assert.match(read('midirouter-home-state'), /^state=failed\nap=off\n.*\n.*\nmessage=Not found, or/, stderr);
});

test('home-wifi.sh ap-off is a trial of its own; ap-on takes it back at once', t => {
    const { root, run } = setup(t);
    const trial = join(root, 'run/midirouter-home-trial.conf');
    const kept = join(root, 'etc/home-wifi.conf');
    const before = readFileSync(kept, 'utf8');
    const off = run('home-wifi.sh', ['ap-off']);
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.log, /--on-active=300 \S*home-wifi\.sh end-trial/);
    assert.equal(readFileSync(trial, 'utf8'), `${before}#ap=off\n`);
    assert.equal(readFileSync(kept, 'utf8'), before, 'unless kept it goes back to both');
    assert.equal(run('home-wifi.sh', ['keep']).status, 0);
    assert.equal(readFileSync(kept, 'utf8'), `${before}#ap=off\n`);
    assert.equal(run('home-wifi.sh', ['ap-on']).status, 0);
    assert.equal(readFileSync(kept, 'utf8'), before);
    assert.equal(run('home-wifi.sh', ['set'], 'Home\nlong enough\nn\n').status, 0);
    assert.match(readFileSync(trial, 'utf8'), /\n#ap=off\n$/);
});

test('the access point has the name that was set, next to the home network and alone; an empty one takes it back', t => {
    const { root, run, read } = setup(t);
    const file = join(root, 'etc/ap-name');
    const hex = Buffer.from('Сцена 1').toString('hex');
    const set = run('home-wifi.sh', ['name'], 'Сцена 1\n');
    assert.equal(set.status, 0, set.stderr);
    assert.equal(readFileSync(file, 'utf8'), `${hex}\n`);
    assert.match(set.log, /systemd-run .*restart midirouter-ap\.service/);
    const both = run('start-ap.sh');
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /SSID: Сцена 1/);
    const config = read('midirouter-hostapd-home.conf');
    assert.match(config, new RegExp(`^ssid2=${hex}\\nutf8_ssid=1$`, 'm'));
    assert.doesNotMatch(config, /^ssid=/m);
    assert.match(config, /^interface=uap0$/m);
    assert.match(config, /^channel=44$/m);
    rmSync(join(root, 'etc/home-wifi.conf'));
    const alone = run('start-ap.sh');
    assert.equal(alone.status, 0, alone.stderr);
    assert.deepEqual(alone.log.match(/^hostapd \S+/gm), [`hostapd ${root}/run/midirouter-hostapd-named.conf`]);
    assert.notEqual(run('home-wifi.sh', ['name'], `${'x'.repeat(33)}\n`).status, 0);
    assert.equal(run('home-wifi.sh', ['name'], '\n').status, 0);
    assert.equal(existsSync(file), false);
});

test('a name hostapd refuses: the access point starts with the usual one', t => {
    const { root, run } = setup(t, { home: false });
    writeFileSync(join(root, 'etc/ap-name'), '61\n');
    const stub = join(root, 'stub');
    writeFileSync(stub, readFileSync(stub, 'utf8').replace('hostapd) ', 'hostapd) case "$*" in *named*) exit 1;; esac\n'));
    const { status, stderr, log } = run('start-ap.sh');
    assert.equal(status, 0, stderr);
    assert.match(log.match(/^hostapd \S+/gm).at(-1), /ap\/etc\/hostapd\.conf$/);
});

test('another home network is tried while the one before stays saved, and the end of the trial goes back to it', t => {
    const { root, run } = setup(t);
    const kept = join(root, 'etc/home-wifi.conf');
    const before = readFileSync(kept, 'utf8');
    assert.equal(run('home-wifi.sh', ['set'], 'Other\nlong enough\ny\n').status, 0);
    assert.equal(readFileSync(kept, 'utf8'), before);
    writeFileSync(join(root, 'run/midirouter-home-state'), 'state=failed\n');
    const end = run('home-wifi.sh', ['end-trial']);
    assert.equal(end.status, 0, end.stderr);
    assert.equal(existsSync(join(root, 'run/midirouter-home-trial.conf')), false);
    assert.equal(readFileSync(kept, 'utf8'), before);
    assert.match(end.log, /restart midirouter-ap\.service/);
});
