import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = name => readFileSync(join(import.meta.dirname, '..', name), 'utf8');

test('the systemd unit lets the router open port 80 for the listen page', () => {
    assert.match(read('midirouter.service'), /^AmbientCapabilities=.*\bCAP_NET_BIND_SERVICE\b/m);
});

test('bootstrap and enable-autostart install that unit and point to the listen page', () => {
    for (const script of ['bootstrap.sh', 'enable-autostart.sh']) {
        const text = read(script);
        assert.match(text, /cp (?:-f )?"\$\{REPO_DIR\}\/midirouter\.service"/, `${script} copies midirouter.service`);
        assert.match(text, /listen page/i, `${script} mentions the listen page`);
    }
});

test('install.sh is bootstrap.sh under its old name; bootstrap installs what the router needs', () => {
    assert.match(read('install.sh'), /exec bash .*bootstrap\.sh/);
    const text = read('bootstrap.sh');
    for (const pkg of ['nodejs', 'build-essential', 'python3', 'alsa-utils', 'libasound2-dev', 'libasound2-plugins'])
        assert.match(text, new RegExp(`\\b${pkg}\\b`), `bootstrap installs ${pkg}`);
    assert.match(text, /rate_converter "speexrate_medium"/, 'speex resampling for plughw');
    assert.match(text, /enable_ump=0/);
    assert.doesNotMatch(text, /WIFI_PASS="[^$"]/, 'no Wi-Fi password in the repository');
});

test('the hotspot installer can run without a question and points its unit at its own folder', () => {
    const text = read('wifi-ap/install.sh');
    assert.match(text, /AP_AUTOSTART/);
    assert.match(text, /ExecStart=\$\{SCRIPT_DIR\}\/start-ap\.sh/);
});

test('the hotspot leaves 10.0.0.1:80 to the listen page before it redirects everything else', () => {
    const text = read('wifi-ap/start-ap.sh');
    const keep = text.indexOf('-d 10.0.0.1 --dport 80 -j RETURN');
    const redirect = text.indexOf('-j REDIRECT --to-port ${WEB_PORT}');
    assert.ok(keep > 0 && redirect > keep, 'the RETURN rule comes before the REDIRECT rule');
    const ssh = text.indexOf('-d 10.0.0.1 --dport 22 -j RETURN');
    assert.ok(ssh > 0 && redirect > ssh, 'SSH over the hotspot reaches the Pi');
});
