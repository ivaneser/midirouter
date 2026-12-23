import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { HomeWifi, McpAccess, mcpAddresses } from '../mcp-access.js';
import { tokenText, wifiText } from '../frontend/js/mcp.js';

const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'mcp-')); t.after(() => rmSync(dir, { recursive: true })); return dir; };
const v4 = address => [{ address, family: 'IPv4', internal: address.startsWith('127.') }, { address: 'fe80::1', family: 'IPv6', internal: false }];

test('the addresses: networks around first, the own access point last, on whichever interface', () => {
    const list = mcpAddresses(4000, { lo: v4('127.0.0.1'), uap0: v4('10.0.0.1'), ztabc: v4('10.251.1.2'), wlan0: v4('192.168.1.77'), eth0: v4('169.254.3.4') });
    assert.deepEqual(list.map(a => a.kind), ['home', 'zerotier', 'hotspot']);
    assert.equal(list[0].url, 'http://192.168.1.77:4000/mcp');
    assert.equal(mcpAddresses(3000, { wlan0: v4('192.168.1.77'), eth0: v4('192.168.1.78') })[0].kind, 'cable', 'the cable wins');
    assert.deepEqual(mcpAddresses(3000, { wlan0: v4('10.0.0.1') }).map(a => a.kind), ['hotspot']);
});

test('a port of its own serves only /mcp, is kept, and a bad or taken one changes nothing', async t => {
    const path = join(temp(t), 'mcp-settings.json');
    const make = () => new McpAccess({ path, pagePort: 3000, handle: (req, res) => res.end('mcp') });
    const taken = createServer();
    await new Promise(resolve => taken.listen(0, '0.0.0.0', resolve));
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '0.0.0.0', resolve));
    const free = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const access = make();
    t.after(() => { access.stop(); taken.close(); });
    await access.start();
    assert.equal(access.port, null);
    await access.setPort(free);
    assert.equal(access.error, null);
    assert.equal(await (await fetch(`http://127.0.0.1:${free}/mcp?profile=compact`)).text(), 'mcp');
    assert.equal((await fetch(`http://127.0.0.1:${free}/`)).status, 404);
    for (const [bad, message] of [[80, /1024/], ['x', /1024/], [70000, /1024/], [taken.address().port, /used by another/]]) {
        await access.setPort(bad);
        assert.match(access.error, message);
        assert.equal(access.port, free);
    }
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { port: free });
    access.stop();
    const next = make();
    await next.start();
    assert.equal(next.port, free, 'after a restart');
    await next.setPort(3000);
    assert.equal(next.port, null, 'the port of the page needs no server of its own');
    await assert.rejects(fetch(`http://127.0.0.1:${free}/mcp`));
});

test('the home Wi-Fi: the password goes through stdin only, and what cannot work is refused here', async t => {
    const dir = temp(t);
    const helper = join(dir, 'home-wifi.sh');
    const source = join(dir, 'source');
    mkdirSync(source);
    for (const folder of [dir, source]) for (const name of ['home-wifi.sh', 'home-lib.sh']) writeFileSync(join(folder, name), name);
    const calls = [];
    const run = (command, args) => {
        const proc = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end(text) { calls.push({ command, args, text }); } }) });
        calls.proc = proc;
        return proc;
    };
    const wifi = new HomeWifi({ run, helper, stateFile: join(dir, 'state'), source, nameFile: join(dir, 'ap-name'), trialFile: join(dir, 'trial'), keptFile: join(dir, 'kept') });
    for (const bad of [{ ssid: '', password: 'long enough' }, { ssid: 'x'.repeat(33), password: 'long enough' }, { ssid: 'a', password: 'short' }, { ssid: 'a\nb', password: 'long enough' }, { ssid: 'a' }])
        await assert.rejects(wifi.run('set', bad));
    await assert.rejects(wifi.run('end-trial'), /Unknown/);
    assert.equal(calls.length, 0);
    const set = wifi.run('set', { ssid: 'Дом', password: 'secret pass' });
    assert.deepEqual(calls[0], { command: 'sudo', args: ['-n', helper, 'set'], text: 'Дом\nsecret pass\ny\n' });
    await assert.rejects(wifi.run('off'), /Still working/);
    calls.proc.emit('close', 0);
    await set;
    const keep = wifi.run('keep');
    calls.proc.stderr.emit('data', 'sudo: a password is required\n');
    calls.proc.emit('close', 1);
    await assert.rejects(keep, /password is required/);

    assert.deepEqual(wifi.status(), { ready: true, mode: 'off', state: null, ap: true, ssid: '', channel: null, message: '', apName: 'midirouter' });
    writeFileSync(join(dir, 'trial'), '');
    assert.match(wifiText(wifi.status()).text, /^Connecting to “Дом”/);
    writeFileSync(join(dir, 'state'), `state=joined\nssid=${Buffer.from('Дом').toString('hex')}\nchannel=44\nmessage=\n`);
    assert.match(wifiText(wifi.status()).text, /Connected to “Дом”, channel 44\. On trial: press Keep/);
    rmSync(join(dir, 'trial'));
    writeFileSync(join(dir, 'kept'), '');
    assert.equal(wifiText(wifi.status()).text, 'Connected to “Дом”, channel 44.');
    writeFileSync(join(dir, 'ap-name'), `${Buffer.from('Сцена').toString('hex')}\n`);
    assert.equal(wifi.status().apName, 'Сцена');
    for (const ssid of ['Ы'.repeat(17), ' a', 'a\nb', undefined]) await assert.rejects(wifi.run('name', { ssid }), /at most 32/);
    writeFileSync(join(dir, 'state'), 'state=joined\nap=off\nssid=61\nchannel=6\nmessage=\n');
    assert.equal(wifiText(wifi.status()).text, "Connected to “a”, channel 6. The Pi's own Wi-Fi is off.");
    writeFileSync(join(source, 'home-lib.sh'), 'newer');
    assert.equal(wifi.status().ready, false, "root's copy is out of date");
    writeFileSync(join(dir, 'state'), 'state=failed\nssid=61\nchannel=\nmessage=Not found\n');
    assert.deepEqual(wifiText(wifi.status()), { text: 'Not connected to “a”: Not found.', error: true });
});

test('the token: made here, asked for, kept with the port, and one from the environment stays', async t => {
    const path = join(temp(t), 'mcp-settings.json');
    const make = fixedToken => new McpAccess({ path, pagePort: 3000, handle() {}, fixedToken });
    const access = make();
    assert.equal(access.allows(undefined), true);
    access.setToken(true);
    const first = access.token;
    assert.match(first, /^[\w-]{32}$/);
    assert.equal(access.allows(`Bearer ${first}`), true);
    for (const wrong of [undefined, '', first, `Bearer ${first}x`, 'Bearer ', `Bearer ${'я'.repeat(32)}`]) assert.equal(access.allows(wrong), false);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(make().token, first, 'after a restart');
    await access.setPort(3000);
    assert.equal(make().token, first);
    access.setToken(true);
    assert.notEqual(access.token, first);
    const fixed = make('from-env');
    fixed.setToken(false);
    assert.equal(fixed.token, 'from-env');
    access.setToken(false);
    assert.equal(access.allows(undefined), true);
    assert.equal(make().token, null);
    assert.doesNotMatch(tokenText('abc', false), /abc/);
});
