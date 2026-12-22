/*
 * ble-midi: one Bluetooth LE MIDI instrument as an ALSA sequencer port named "<name> Bluetooth".
 *
 *   ble-midi <address> <public|random> <name>
 *
 * It replaces the MIDI code of BlueZ, which (5.82) leaves out the time stamp before a message of the same type on
 * another channel, so the instrument takes its channel for a time stamp and a note-off goes to the wrong track; and
 * which stands still for up to 128 ms every 8.2 s. Here every message has its time stamp and its status byte.
 *
 * It talks to the instrument over the kernel's own Bluetooth socket (L2CAP, ATT channel), needs no rights, and connects
 * again whenever the instrument is there. Its state goes to stdout, a line each: connecting, connected, disconnected,
 * error <what>. Built by bluetooth-midi.js: cc -O2 -o ble-midi ble-midi.c -lasound
 */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- MIDI <-> Bluetooth packets --------------------------------------------------------------------------- */

#define PACKET_MAX 244

struct packer {
	uint8_t data[PACKET_MAX];
	int len, cap;
	unsigned ms;		/* time of the packet */
	void (*send)(const uint8_t *data, int len);
};

static void flush_packet(struct packer *p)
{
	if (p->len > 1)
		p->send(p->data, p->len);
	p->len = 0;
}

/* Room for n bytes in the packet; a new packet begins with the high bits of its time. */
static void room(struct packer *p, int n, unsigned ms)
{
	if (p->len && p->len + n > p->cap)
		flush_packet(p);
	if (!p->len) {
		/* A low time of 0 would be the byte 0x80, which the SEQTRAK takes for a note-off: a millisecond later. */
		p->ms = ms & 0x7f ? ms : ms + 1;
		p->data[p->len++] = 0x80 | ((p->ms >> 7) & 0x3f);
	}
}

static void put_stamped(struct packer *p, const uint8_t *m, int n, unsigned ms)
{
	room(p, n + 1, ms);
	p->data[p->len++] = 0x80 | (p->ms & 0x7f);
	memcpy(p->data + p->len, m, n);
	p->len += n;
}

/* Any MIDI bytes made of whole messages, or a piece of a System Exclusive message (it may span packets). */
static void pack(struct packer *p, const uint8_t *m, int n, int sysex, unsigned ms)
{
	if (!sysex) {
		put_stamped(p, m, n, ms);
		return;
	}
	for (int i = 0; i < n; i++) {
		if (m[i] & 0x80) {
			put_stamped(p, m + i, 1, ms);	/* F0, F7 */
		} else {
			room(p, 1, ms);
			p->data[p->len++] = m[i];
		}
	}
}

/* A packet without its time stamps is a plain MIDI stream (running status included). */
static void unpack(const uint8_t *data, int len, void (*byte)(uint8_t))
{
	int stamped = 0;	/* the byte before was a time stamp */

	for (int i = 1; i < len; i++) {
		if ((data[i] & 0x80) && !stamped) {
			stamped = 1;
			continue;
		}
		stamped = 0;
		byte(data[i]);
	}
}

#ifdef CODEC_TEST
/* For the tests: "p <cap> <ms> <hex>..." packs messages, "u <hex>" unpacks one packet. */
static void show(const uint8_t *d, int n) { for (int i = 0; i < n; i++) printf("%02x", d[i]); printf("\n"); }
static void show_byte(uint8_t b) { printf("%02x", b); }
static int unhex(const char *s, uint8_t *out)
{
	int n = 0;
	unsigned v;
	for (; s[0] && s[1] && sscanf(s, "%2x", &v) == 1; s += 2) out[n++] = v;
	return n;
}
int main(int argc, char **argv)
{
	static uint8_t b[65536];
	if (argv[1][0] == 'u') {
		int n = unhex(argv[2], b);
		unpack(b, n, show_byte);
		printf("\n");
		return 0;
	}
	struct packer p = { .cap = atoi(argv[2]), .send = show };
	for (int i = 4; i < argc; i++) {
		int n = unhex(argv[i], b);
		pack(&p, b, n, b[0] == 0xf0 || b[0] < 0x80, atoi(argv[3]));
	}
	flush_packet(&p);
	return 0;
}
#else

#include <alsa/asoundlib.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

/* ---- Bluetooth: the few kernel definitions needed (libbluetooth's headers are not installed everywhere) ---- */

#define BTPROTO_L2CAP 0
#ifndef SOL_BLUETOOTH
#define SOL_BLUETOOTH 274
#endif
#define BT_SECURITY 4
#define ATT_CID 4
#define ATT_MTU 247
#define STEP_MS 8000		/* an answer of the instrument */
#define CONNECT_MS 30000

struct bt_security { uint8_t level, key_size; };
struct sockaddr_l2 {
	sa_family_t family;
	uint16_t psm;
	uint8_t addr[6];
	uint16_t cid;
	uint8_t addr_type;
};

/* The MIDI characteristic 7772e5db-3868-4112-a1a9-f2669d106bf3, lowest byte first. */
static const uint8_t MIDI_IO[16] = { 0xf3, 0x6b, 0x10, 0x9d, 0x66, 0xf2, 0xa9, 0xa1, 0x12, 0x41, 0x68, 0x38, 0xdb, 0xe5, 0x72, 0x77 };

static int sock = -1, mtu = 23;
static uint16_t io_handle;
static snd_seq_t *seq;
static int port;
static snd_midi_event_t *to_alsa, *from_alsa;
static struct packer out;

static void say(const char *what)
{
	printf("%s\n", what);
	fflush(stdout);
}

static unsigned now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (unsigned)(t.tv_sec * 1000ULL + t.tv_nsec / 1000000);
}

static uint16_t get16(const uint8_t *p) { return p[0] | p[1] << 8; }
static void put16(uint8_t *p, uint16_t v) { p[0] = v; p[1] = v >> 8; }

static int att_send(const uint8_t *data, int len)
{
	while (send(sock, data, len, MSG_NOSIGNAL) < 0) {
		struct pollfd w = { .fd = sock, .events = POLLOUT };
		if (errno == EINTR)
			continue;
		if ((errno != EAGAIN && errno != ENOBUFS) || poll(&w, 1, 2000) <= 0)
			return -1;
	}
	return 0;
}

/* What the instrument asks of us: we have nothing to offer, but it must get an answer. True when handled. */
static int att_serve(const uint8_t *d, int n)
{
	if (d[0] == 0x02 && n >= 3) {			/* its packet size */
		uint8_t r[3] = { 0x03, ATT_MTU & 0xff, ATT_MTU >> 8 };
		att_send(r, 3);
		return 1;
	}
	if (d[0] == 0x1d) {				/* indication: confirm */
		uint8_t r = 0x1e;
		att_send(&r, 1);
		return 1;
	}
	if (d[0] == 0x1b)
		return 1;				/* MIDI before we are ready */
	if (!(d[0] & 1) && !(d[0] & 0x40) && d[0] != 0x1e) {	/* any other request: nothing found */
		uint8_t r[5] = { 0x01, d[0], 0, 0, 0x0a };
		if (n >= 3)
			memcpy(r + 2, d + 1, 2);
		att_send(r, 5);
		return 1;
	}
	return 0;
}

/* A request and its answer. Returns the length, or -(error code of the instrument), or -1000 when there is no answer. */
static int att_ask(const uint8_t *q, int qn, uint8_t *a, int size)
{
	unsigned start = now_ms();

	if (att_send(q, qn) < 0)
		return -1000;
	for (;;) {
		struct pollfd w = { .fd = sock, .events = POLLIN };
		int left = STEP_MS - (int)(now_ms() - start);
		if (left <= 0 || poll(&w, 1, left) <= 0)
			return -1000;
		int n = recv(sock, a, size, 0);
		if (n <= 0)
			return -1000;
		if (a[0] == 0x01 && n >= 5 && a[1] == q[0])
			return -a[4];
		if (a[0] == q[0] + 1)
			return n;
		att_serve(a, n);
	}
}

static int connect_to(const uint8_t *addr, int random)
{
	struct sockaddr_l2 me = { .family = AF_BLUETOOTH, .cid = ATT_CID, .addr_type = 1 };
	struct sockaddr_l2 it = { .family = AF_BLUETOOTH, .cid = ATT_CID, .addr_type = random ? 2 : 1 };
	socklen_t size = sizeof(int);
	int err = 0;

	memcpy(it.addr, addr, 6);
	sock = socket(AF_BLUETOOTH, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, BTPROTO_L2CAP);
	if (sock < 0 || bind(sock, (struct sockaddr *)&me, sizeof(me)) < 0)
		return -1;
	if (connect(sock, (struct sockaddr *)&it, sizeof(it)) < 0) {
		struct pollfd w = { .fd = sock, .events = POLLOUT };
		if (errno != EINPROGRESS && errno != EAGAIN)
			return -1;
		if (poll(&w, 1, CONNECT_MS) <= 0) {
			errno = ETIMEDOUT;
			return -1;
		}
		if (getsockopt(sock, SOL_SOCKET, SO_ERROR, &err, &size) < 0 || err) {
			errno = err;
			return -1;
		}
	}
	return 0;
}

/* Finds the MIDI characteristic and asks for its notifications. */
static const char *open_midi(void)
{
	uint8_t q[8], a[512];
	uint16_t from = 1, notify = 0, last = 0xffff;
	int n;

	q[0] = 0x02;
	put16(q + 1, ATT_MTU);
	n = att_ask(q, 3, a, sizeof(a));
	if (n == -1000)
		return "no answer";
	mtu = n >= 3 && get16(a + 1) > 23 ? get16(a + 1) : 23;
	if (mtu > ATT_MTU)
		mtu = ATT_MTU;

	io_handle = 0;
	for (;;) {				/* characteristics, in the order of their handles */
		q[0] = 0x08;
		put16(q + 1, from);
		put16(q + 3, 0xffff);
		put16(q + 5, 0x2803);
		n = att_ask(q, 7, a, sizeof(a));
		if (n == -1000)
			return "no answer";
		if (n < 0)
			break;
		int each = a[1];
		if (each < 7)
			break;
		for (int i = 2; i + each <= n; i += each) {
			uint16_t handle = get16(a + i);
			if (io_handle && last == 0xffff)
				last = handle - 1;
			if (each == 21 && !memcmp(a + i + 5, MIDI_IO, 16))
				io_handle = get16(a + i + 3);
			from = handle + 1;
		}
		if (last != 0xffff || !from)
			break;
	}
	if (!io_handle)
		return "it offers no MIDI";

	for (from = io_handle + 1; !notify && from && from <= last;) {	/* its switch for notifications */
		q[0] = 0x04;
		put16(q + 1, from);
		put16(q + 3, last);
		n = att_ask(q, 5, a, sizeof(a));
		if (n == -1000)
			return "no answer";
		if (n < 6)
			break;
		int each = a[1] == 1 ? 4 : 18;
		for (int i = 2; i + each <= n; i += each) {
			if (each == 4 && get16(a + i + 2) == 0x2902)
				notify = get16(a + i);
			from = get16(a + i) + 1;
		}
	}
	if (!notify)
		return "it does not send MIDI";

	for (int secure = 0;; secure = 1) {
		q[0] = 0x12;
		put16(q + 1, notify);
		put16(q + 3, 1);
		n = att_ask(q, 5, a, sizeof(a));
		if (n >= 0)
			break;
		/* 5, 8, 12, 15: it wants an encrypted link, that is pairing. */
		if (secure || (n != -5 && n != -8 && n != -12 && n != -15))
			return n == -1000 ? "no answer" : "it refused the connection";
		struct bt_security medium = { .level = 2 };
		if (setsockopt(sock, SOL_BLUETOOTH, BT_SECURITY, &medium, sizeof(medium)) < 0)
			return "pairing failed";
	}
	/* The standard has the player read the characteristic once; the answer does not matter. */
	q[0] = 0x0a;
	put16(q + 1, io_handle);
	return att_ask(q, 3, a, sizeof(a)) == -1000 ? "no answer" : NULL;
}

/* ---- ALSA --------------------------------------------------------------------------------------------------- */

static int open_port(const char *name)
{
	char title[80];

	if (snd_seq_open(&seq, "default", SND_SEQ_OPEN_DUPLEX, SND_SEQ_NONBLOCK) < 0) {
		seq = NULL;
		return -1;
	}
	snd_seq_set_client_name(seq, name);
	snd_seq_set_client_pool_input(seq, 1000);
	snprintf(title, sizeof(title), "%s Bluetooth", name);
	port = snd_seq_create_simple_port(seq, title,
		SND_SEQ_PORT_CAP_READ | SND_SEQ_PORT_CAP_SUBS_READ | SND_SEQ_PORT_CAP_WRITE | SND_SEQ_PORT_CAP_SUBS_WRITE,
		SND_SEQ_PORT_TYPE_MIDI_GENERIC | SND_SEQ_PORT_TYPE_HARDWARE);
	return port;
}

static void to_port(uint8_t byte)
{
	snd_seq_event_t ev;

	snd_seq_ev_clear(&ev);
	if (snd_midi_event_encode_byte(to_alsa, byte, &ev) != 1 || ev.type == SND_SEQ_EVENT_NONE)
		return;
	snd_seq_ev_set_source(&ev, port);
	snd_seq_ev_set_subs(&ev);
	snd_seq_ev_set_direct(&ev);
	snd_seq_event_output_direct(seq, &ev);
}

static int lost;	/* the link is gone */
static void to_air(const uint8_t *data, int len)
{
	uint8_t pdu[PACKET_MAX + 3] = { 0x52 };		/* write without response */

	put16(pdu + 1, io_handle);
	memcpy(pdu + 3, data, len);
	if (att_send(pdu, len + 3) < 0)
		lost = 1;
}

/* Everything that waits in the port, in as few packets as it fits. */
static void from_port(void)
{
	snd_seq_event_t *ev;
	uint8_t m[16];
	int r;

	while ((r = snd_seq_event_input(seq, &ev)) >= 0 || r == -ENOSPC) {
		if (r == -ENOSPC) {
			say("error too much MIDI at once, some of it was dropped");
			continue;
		}
		if (ev->type == SND_SEQ_EVENT_SYSEX) {
			pack(&out, ev->data.ext.ptr, ev->data.ext.len, 1, now_ms());
		} else {
			int n = snd_midi_event_decode(from_alsa, m, sizeof(m), ev);
			if (n > 0)
				pack(&out, m, n, 0, now_ms());
		}
		if (lost)
			return;
	}
	flush_packet(&out);
}

static void run(void)
{
	uint8_t d[512];

	out = (struct packer){ .cap = mtu - 3 < PACKET_MAX ? mtu - 3 : PACKET_MAX, .send = to_air };
	snd_midi_event_reset_encode(to_alsa);
	lost = 0;
	while (!lost) {
		struct pollfd w[9] = { { .fd = sock, .events = POLLIN } };
		int n = snd_seq_poll_descriptors(seq, w + 1, 8, POLLIN);
		if (poll(w, n + 1, -1) < 0 && errno != EINTR)
			return;
		if (w[0].revents) {
			int len = recv(sock, d, sizeof(d), 0);
			if (len == 0 || (len < 0 && errno != EAGAIN && errno != EINTR))
				return;
			if (len > 3 && d[0] == 0x1b && get16(d + 1) == io_handle)
				unpack(d + 3, len - 3, to_port);
			else if (len > 0)
				att_serve(d, len);
		}
		from_port();
	}
}

int main(int argc, char **argv)
{
	uint8_t addr[6];
	unsigned v[6];

	if (argc != 4 || sscanf(argv[1], "%2x:%2x:%2x:%2x:%2x:%2x", v, v + 1, v + 2, v + 3, v + 4, v + 5) != 6) {
		fprintf(stderr, "usage: ble-midi <address> <public|random> <name>\n");
		return 2;
	}
	for (int i = 0; i < 6; i++)
		addr[i] = v[5 - i];
	prctl(PR_SET_PDEATHSIG, SIGTERM);	/* it ends with the router */
	if (snd_midi_event_new(65536, &to_alsa) < 0 || snd_midi_event_new(64, &from_alsa) < 0)
		return 1;
	snd_midi_event_no_status(from_alsa, 1);	/* the status byte in every message */

	for (;;) {
		char text[120];
		const char *problem;

		say("connecting");
		if (connect_to(addr, !strcmp(argv[2], "random")) < 0) {
			snprintf(text, sizeof(text), "error %s", strerror(errno));
			say(text);
		} else if ((problem = open_midi())) {
			snprintf(text, sizeof(text), "error %s", problem);
			say(text);
		} else if (open_port(argv[3]) < 0) {
			say("error no ALSA port");
		} else {
			snprintf(text, sizeof(text), "connected %d", mtu);
			say(text);
			run();
			say("disconnected");
		}
		if (seq)
			snd_seq_close(seq);
		seq = NULL;
		if (sock >= 0)
			close(sock);
		sock = -1;
		sleep(2);
	}
}
#endif
