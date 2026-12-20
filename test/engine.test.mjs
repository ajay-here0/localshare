import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Sha256, crc32, fragments, Reassembler, Peer, Sender, MIN_WINDOW, MAX_WINDOW } from '../js/engine.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- seeded RNG so failures are reproducible
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// ---- in-memory link pair with latency, jitter (reordering), loss and corruption
function makePair({ latency = 1, jitter = 0, dropChunk = 0, dropAck = 0, corrupt = 0, seed = 1 } = {}) {
  const rand = rng(seed);
  const peers = {};
  const stats = { droppedChunks: 0, droppedAcks: 0, corrupted: 0, chunkFrames: 0 };
  const mk = (name, other) => ({
    sendControl(obj) {
      if (obj.t === 'ack' && rand() < dropAck) { stats.droppedAcks++; return; }
      const m = JSON.parse(JSON.stringify(obj));
      setTimeout(() => peers[other].handleControl(m), latency + rand() * jitter);
    },
    sendBinary(frame) {
      stats.chunkFrames++;
      if (rand() < dropChunk) { stats.droppedChunks++; return; }
      let f = new Uint8Array(frame);
      if (rand() < corrupt) { f[f.length - 1] ^= 0xff; stats.corrupted++; }
      setTimeout(() => peers[other].handleBinary(f), latency + rand() * jitter);
    },
    drain: () => Promise.resolve(),
  });
  const A = mk('A', 'B'), B = mk('B', 'A');
  return { A, B, peers, stats };
}

function memSink(store) {
  return async (meta, f) => {
    const buf = new Uint8Array(meta.size);
    store[f] = { buf, meta };
    return {
      write: async (off, data) => { buf.set(data, off); },
      close: async () => new Blob([buf]),
    };
  };
}

const NET = { ackBatch: 3, ackDelay: 5, chunkSize: 16 * 1024, timeoutMin: 80, timeoutInit: 120, tickMs: 20, maxRetries: 12 };

function setup(pairOpts, peerOpts = NET) {
  const pair = makePair(pairOpts);
  const a = new Peer(pair.A, peerOpts), b = new Peer(pair.B, peerOpts);
  pair.peers.A = a; pair.peers.B = b;
  return { a, b, pair };
}

function mkFile(name, size, seed = 7) {
  const r = rng(seed);
  const u = new Uint8Array(size);
  for (let i = 0; i < size; i++) u[i] = (r() * 256) | 0;
  return Object.assign(new Blob([u]), { name, data: u });
}

function waitEnd(x) { return new Promise((res) => x.on('end', res)); }

async function run(opts, files, { window = 25, auto = true } = {}) {
  const { a, b, pair } = setup(opts);
  const store = [];
  const done = [];
  const incoming = new Promise((res) => b.on('incoming', (r) => {
    r.on('file', (x) => done.push(x));
    if (auto) r.accept(memSink(store));
    res(r);
  }));
  const s = a.send(files, { window });
  const sEnd = waitEnd(s);
  const r = await incoming;
  const rEnd = waitEnd(r);
  const se = await sEnd;
  const re = await rEnd;
  return { s, r, se, re, store, done, pair };
}

// ------------------------------------------------------------------ primitives

test('SHA-256 matches node crypto for many sizes and split updates', () => {
  for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100000]) {
    const d = crypto.randomBytes(n);
    assert.equal(new Sha256().update(d).digest(), sha(d), `size ${n}`);
    const h = new Sha256();
    let o = 0;
    while (o < n) { const k = 1 + ((o * 7) % 97); h.update(d.subarray(o, o + k)); o += k; }
    assert.equal(h.digest(), sha(d), `split ${n}`);
  }
  assert.equal(new Sha256().update(new TextEncoder().encode('abc')).digest(),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('CRC32 known vector', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('fragmenting and reassembling frames', () => {
  for (const n of [0, 1, 100, 60 * 1024, 60 * 1024 + 1, 512 * 1024 + 16]) {
    const d = crypto.randomBytes(n);
    const re = new Reassembler();
    let out = null, parts = 0;
    for (const f of fragments(d, 60 * 1024)) { parts++; assert.ok(f.length <= 60 * 1024 + 1); out = re.push(f); }
    assert.ok(out, 'frame complete');
    assert.equal(Buffer.compare(Buffer.from(out), d), 0, `size ${n}`);
    assert.equal(parts, Math.max(1, Math.ceil(n / (60 * 1024))));
  }
});

test('window is clamped to 20-30', () => {
  const link = { sendControl() {}, sendBinary() {}, drain: async () => {} };
  assert.equal(new Sender(link, [], { window: 5 }).window, MIN_WINDOW);
  assert.equal(new Sender(link, [], { window: 99 }).window, MAX_WINDOW);
  assert.equal(new Sender(link, [], { window: 27 }).window, 27);
});

// ------------------------------------------------------------------ transfers

test('clean link: file arrives intact, window is respected and actually filled', async () => {
  const f = mkFile('a.bin', 3 * 1024 * 1024 + 123);
  const { s, se, re, store, pair } = await run({ latency: 3 }, [f], { window: 25 });
  assert.equal(se.status, 'done');
  assert.equal(re.status, 'done');
  assert.equal(sha(store[0].buf), sha(f.data));
  assert.equal(s.maxActive, 25, 'never above, and reaches, the window');
  assert.equal(s.retransmits, 0);
  assert.equal(pair.stats.chunkFrames, Math.ceil(f.size / NET.chunkSize));
});

test('each window size 20..30 works', async () => {
  const f = mkFile('w.bin', 1024 * 1024);
  for (const w of [20, 24, 30]) {
    const { s, se, store } = await run({ latency: 1, jitter: 3, seed: w }, [f], { window: w });
    assert.equal(se.status, 'done');
    assert.equal(s.maxActive, w);
    assert.equal(sha(store[0].buf), sha(f.data));
  }
});

test('multiple files, including empty and tiny ones', async () => {
  const files = [mkFile('one.bin', 100000, 1), mkFile('empty.txt', 0), mkFile('tiny.bin', 1, 3), mkFile('two.bin', 16 * 1024 * 5, 4)];
  const { se, re, store, done } = await run({ latency: 1, jitter: 2 }, files);
  assert.equal(se.status, 'done');
  assert.equal(re.status, 'done');
  assert.equal(done.length, 4);
  files.forEach((f, i) => assert.equal(sha(store[i].buf), sha(f.data), f.name));
});

test('lossy link: lost chunks and lost ACKs are recovered by retransmission', async () => {
  const f = mkFile('lossy.bin', 2 * 1024 * 1024, 11);
  const { s, se, re, store, pair } = await run(
    { latency: 2, jitter: 10, dropChunk: 0.12, dropAck: 0.12, seed: 42 }, [f], { window: 22 });
  assert.equal(se.status, 'done', se.error);
  assert.equal(re.status, 'done');
  assert.equal(sha(store[0].buf), sha(f.data));
  assert.ok(pair.stats.droppedChunks > 0 && pair.stats.droppedAcks > 0, 'test really dropped things');
  assert.ok(s.retransmits > 0, 'retransmissions happened');
  assert.ok(s.maxActive <= 22);
});

test('corrupted chunks are rejected by CRC and resent', async () => {
  const f = mkFile('c.bin', 1024 * 1024, 5);
  const { s, r, se, store, pair } = await run({ latency: 1, jitter: 4, corrupt: 0.1, seed: 9 }, [f]);
  assert.equal(se.status, 'done', se.error);
  assert.equal(sha(store[0].buf), sha(f.data));
  assert.ok(pair.stats.corrupted > 0);
  assert.equal(r.corrupt, pair.stats.corrupted);
  assert.ok(s.retransmits >= pair.stats.corrupted);
});

test('duplicate chunks are ignored and not counted as progress', async () => {
  // very aggressive timeout on a slow-ish link forces duplicates
  const f = mkFile('d.bin', 512 * 1024, 6);
  const { s, r, se, store } = await run({ latency: 40, jitter: 20, seed: 3 }, [f]);
  assert.equal(se.status, 'done', se.error);
  assert.equal(sha(store[0].buf), sha(f.data));
  assert.equal(s.bytesDone, f.size);
  assert.equal(r.bytesDone, f.size, 'receiver counts unique bytes only');
});

test('end-to-end SHA-256 catches a receiver that silently stores wrong data', async () => {
  const { a, b } = setup({ latency: 1 });
  const f = mkFile('bad.bin', 200000, 8);
  b.on('incoming', (r) => r.accept(async () => {
    const buf = new Uint8Array(f.size);
    return { write: async (o, d) => { buf.set(d, o); if (o === 0) buf[0] ^= 1; }, close: async () => new Blob([buf]) };
  }));
  const s = a.send([f]);
  const se = await waitEnd(s);
  assert.equal(se.status, 'failed');
  assert.match(se.error, /SHA-256/);
});

test('receiver can reject', async () => {
  const { a, b } = setup({ latency: 1 });
  b.on('incoming', (r) => r.reject());
  const s = a.send([mkFile('x.bin', 1000)]);
  assert.equal((await waitEnd(s)).status, 'rejected');
});

test('nothing is sent before the receiver accepts', async () => {
  const { a, b, pair } = setup({ latency: 1 });
  let rx;
  b.on('incoming', (r) => { rx = r; });
  a.send([mkFile('x.bin', 100000)]);
  await sleep(100);
  assert.equal(pair.stats.chunkFrames, 0);
  assert.equal(rx.status, 'offered');
});

test('sender cancel stops everything', async () => {
  const { a, b, pair } = setup({ latency: 5 });
  let rx;
  b.on('incoming', (r) => { rx = r; r.accept(memSink([])); });
  const s = a.send([mkFile('big.bin', 4 * 1024 * 1024)]);
  await sleep(40);
  s.cancel();
  const re = await waitEnd(rx);
  assert.equal(s.status, 'cancelled');
  assert.equal(re.status, 'cancelled-by-peer');
  const frames = pair.stats.chunkFrames;
  await sleep(100);
  assert.equal(pair.stats.chunkFrames, frames, 'no more chunks after cancel');
});

test('receiver cancel stops the sender', async () => {
  const { a, b } = setup({ latency: 5 });
  b.on('incoming', (r) => { r.accept(memSink([])); setTimeout(() => r.cancel(), 40); });
  const s = a.send([mkFile('big.bin', 4 * 1024 * 1024)]);
  assert.equal((await waitEnd(s)).status, 'cancelled-by-peer');
});

test('pause stops new chunks, resume finishes the file', async () => {
  const { a, b, pair } = setup({ latency: 4 });
  const store = [];
  let rx;
  b.on('incoming', (r) => { rx = r; r.accept(memSink(store)); });
  const f = mkFile('p.bin', 2 * 1024 * 1024, 13);
  const s = a.send([f]);
  await sleep(40);
  s.pause();
  await sleep(60); // let in-flight chunks settle
  const frames = pair.stats.chunkFrames;
  await sleep(150);
  assert.equal(pair.stats.chunkFrames, frames, 'no new chunks while paused');
  assert.equal(s.status, 'paused');
  s.resume();
  assert.equal((await waitEnd(s)).status, 'done');
  await waitEnd(rx);
  assert.equal(sha(store[0].buf), sha(f.data));
});

test('both directions at the same time over one connection', async () => {
  const { a, b } = setup({ latency: 2, jitter: 4, dropChunk: 0.05, seed: 77 });
  const sa = [], sb = [];
  a.on('incoming', (r) => r.accept(memSink(sa)));
  b.on('incoming', (r) => r.accept(memSink(sb)));
  const f1 = mkFile('from-a.bin', 600000, 21), f2 = mkFile('from-b.bin', 700000, 22);
  const s1 = a.send([f1]), s2 = b.send([f2]);
  const [e1, e2] = await Promise.all([waitEnd(s1), waitEnd(s2)]);
  assert.equal(e1.status, 'done', e1.error);
  assert.equal(e2.status, 'done', e2.error);
  assert.equal(sha(sb[0].buf), sha(f1.data));
  assert.equal(sha(sa[0].buf), sha(f2.data));
});

test('second offer while receiving is rejected as busy', async () => {
  const { a, b } = setup({ latency: 3 });
  b.on('incoming', (r) => r.accept(memSink([])));
  a.send([mkFile('first.bin', 2 * 1024 * 1024)]);
  await sleep(10);
  const a2 = new Sender(pairOf(a), [mkFile('second.bin', 1000)], NET);
  function pairOf(peer) { return peer.link; }
  a.sender2 = a2; a.sender2.start();
  a.handleControl = a.handleControl.bind(a);
  // route replies for the second sender
  const orig = a.handleControl;
  a.handleControl = (m) => { a2.onControl(m); orig(m); };
  const e = await waitEnd(a2);
  assert.equal(e.status, 'rejected');
});

test('timeouts adapt to the measured round trip', async () => {
  const f = mkFile('rtt.bin', 1024 * 1024);
  const { s } = await run({ latency: 25, jitter: 0 }, [f]);
  assert.ok(s.srtt !== null && s.srtt >= 40, `srtt ${s.srtt}`);
  assert.ok(s.rto >= NET.timeoutMin);
});

test('gives up with a clear error after too many retries (dead link)', async () => {
  const { a, b } = setup({ latency: 1, dropChunk: 1, seed: 5 }, { ...NET, maxRetries: 2, timeoutMin: 30, timeoutInit: 40 });
  b.on('incoming', (r) => r.accept(memSink([])));
  const s = a.send([mkFile('dead.bin', 100000)]);
  const e = await waitEnd(s);
  assert.equal(e.status, 'failed');
  assert.match(e.error, /never acknowledged/);
});
