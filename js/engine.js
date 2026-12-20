// LocalShare transfer engine.
// Pure JavaScript, no DOM or WebRTC dependencies, so it runs in the browser and in Node tests.
//
//   Sender   - cuts files into chunks, keeps a sliding window of 20-30 chunks in flight,
//              tracks ACKs, retransmits timed-out chunks with an adaptive timeout.
//   Receiver - accepts chunks in any order, validates (length + CRC32), writes each chunk at its
//              byte offset, ACKs only after the write finished, verifies SHA-256 at the end.
//   Peer     - routes protocol messages so one connection can send and receive at the same time.
//
// A "link" is any object with:
//   sendControl(obj)       send a small JSON message
//   sendBinary(uint8array) send one chunk frame
//   drain()                Promise that resolves when it is safe to queue more data (back-pressure)

export const CHUNK_SIZE = 512 * 1024;
export const MIN_WINDOW = 20;
export const MAX_WINDOW = 30;
const HEADER = 16;

// ---------------------------------------------------------------- helpers

export class Emitter {
  on(ev, fn) {
    (this._l ??= {})[ev] ??= [];
    this._l[ev].push(fn);
    return this;
  }
  emit(ev, ...a) {
    for (const fn of (this._l?.[ev] ?? [])) {
      try { fn(...a); } catch (e) { console.error('listener error', e); }
    }
  }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const randomId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

let CRC_T = null;
export function crc32(u8) {
  if (!CRC_T) {
    CRC_T = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_T[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- incremental SHA-256
// WebCrypto cannot hash incrementally, and multi-GB files cannot be loaded in RAM.

const PRIMES = [];
for (let n = 2; PRIMES.length < 64; n++) {
  let p = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) { p = false; break; }
  if (p) PRIMES.push(n);
}
const frac32 = (x) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
const K256 = Int32Array.from(PRIMES, (p) => frac32(Math.cbrt(p)) | 0);
const H256 = Int32Array.from(PRIMES.slice(0, 8), (p) => frac32(Math.sqrt(p)) | 0);

export class Sha256 {
  constructor() {
    this.h = Int32Array.from(H256);
    this.buf = new Uint8Array(64);
    this.bl = 0;
    this.len = 0;
    this.w = new Int32Array(64);
  }
  _block(b, o) {
    const w = this.w, h = this.h;
    for (let i = 0; i < 16; i++, o += 4) w[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], c = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((c >>> 17) | (c << 15)) ^ ((c >>> 19) | (c << 13)) ^ (c >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b2 = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K256[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const mj = (a & b2) ^ (a & c) ^ (b2 & c);
      const t2 = (S0 + mj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b2; b2 = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b2) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  update(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.len += u8.length;
    let i = 0;
    if (this.bl) {
      while (i < u8.length && this.bl < 64) this.buf[this.bl++] = u8[i++];
      if (this.bl === 64) { this._block(this.buf, 0); this.bl = 0; }
    }
    for (; i + 64 <= u8.length; i += 64) this._block(u8, i);
    while (i < u8.length) this.buf[this.bl++] = u8[i++];
    return this;
  }
  digest() {
    const bits = this.len * 8;
    const pad = new Uint8Array(((this.bl < 56 ? 56 : 120) - this.bl) + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(pad.length - 8, Math.floor(bits / 4294967296));
    dv.setUint32(pad.length - 4, bits >>> 0);
    const saved = this.len;
    this.update(pad);
    this.len = saved;
    return Array.from(this.h, (x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }
}

// ---------------------------------------------------------------- framing
// RTCDataChannel messages are limited (256 KiB in Chrome), a 512 KiB chunk frame is split into
// fragments. Fragments of one frame are always sent back-to-back on an ordered channel.

export function* fragments(frame, maxPayload = 60 * 1024) {
  const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (u8.length <= maxPayload) {
    const m = new Uint8Array(u8.length + 1);
    m.set(u8, 1);
    yield m;
    return;
  }
  for (let o = 0; o < u8.length; o += maxPayload) {
    const end = Math.min(o + maxPayload, u8.length);
    const m = new Uint8Array(end - o + 1);
    m[0] = end === u8.length ? 2 : 1;
    m.set(u8.subarray(o, end), 1);
    yield m;
  }
}

export class Reassembler {
  constructor() { this.parts = []; this.size = 0; }
  // returns a complete frame (Uint8Array) or null if more fragments are needed
  push(msg) {
    const u8 = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
    const flag = u8[0];
    if (flag === 0 && !this.parts.length) return u8.subarray(1);
    this.parts.push(u8.subarray(1));
    this.size += u8.length - 1;
    if (flag === 1) return null;
    const out = new Uint8Array(this.size);
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    this.parts = []; this.size = 0;
    return out;
  }
}

function buildFrame(fileNo, index, data) {
  const out = new Uint8Array(HEADER + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, 1);
  dv.setUint16(2, fileNo);
  dv.setUint32(4, index);
  dv.setUint32(8, data.length);
  dv.setUint32(12, crc32(data));
  out.set(data, HEADER);
  return out;
}

// ---------------------------------------------------------------- Sender

export class Sender extends Emitter {
  constructor(link, files, opts = {}) {
    super();
    const { window = 25, chunkSize = CHUNK_SIZE, minWindow = MIN_WINDOW, maxWindow = MAX_WINDOW,
      maxRetries = 6, timeoutMin = 3000, timeoutInit = 8000, tickMs = 250 } = opts;
    this.link = link;
    this.files = files;
    this.cs = chunkSize;
    this.minWindow = minWindow;
    this.maxWindow = maxWindow;
    this.window = clamp(Math.round(window), minWindow, maxWindow);
    this.maxRetries = maxRetries;
    this.timeoutMin = timeoutMin;
    this.rto = timeoutInit;
    this.tickMs = tickMs;
    this.srtt = null;
    this.rttvar = 0;
    this.id = randomId();
    this.status = 'idle';
    this.error = null;
    this.cur = null;
    this.fileNo = 0;
    this.bytesDone = 0;
    this.totalBytes = files.reduce((s, f) => s + f.size, 0);
    this.retransmits = 0;
    this.maxActive = 0;
    this._samples = [];
    this._paused = false;
    this._stopped = false;
    this._pumping = false;
  }

  setWindow(n) { this.window = clamp(Math.round(n), this.minWindow, this.maxWindow); this._pump(); }

  start() {
    this.status = 'waiting';
    this.link.sendControl({
      t: 'offer', id: this.id, cs: this.cs,
      files: this.files.map((f) => ({ name: f.name, size: f.size, type: f.type || '' })),
    });
    this._emitProgress();
  }

  pause() {
    if (this.status !== 'sending') return;
    this._paused = true;
    this.status = 'paused';
    this._emitProgress();
  }

  resume() {
    if (this.status !== 'paused') return;
    this._paused = false;
    this.status = 'sending';
    const now = Date.now();
    if (this.cur) for (const e of this.cur.outstanding.values()) if (e.sentAt) e.sentAt = now;
    this._emitProgress();
    this._pump();
  }

  cancel() {
    if (this._stopped) return;
    this.link.sendControl({ t: 'scancel', id: this.id });
    this._end('cancelled');
  }

  onControl(m) {
    if (m.id !== this.id || this._stopped) return;
    switch (m.t) {
      case 'accept': this._begin(); break;
      case 'reject': this._end('rejected'); break;
      case 'ack': this._onAck(m); break;
      case 'fileResult': this._onFileResult(m); break;
      case 'rcancel': this._end('cancelled-by-peer'); break;
    }
  }

  _begin() {
    if (this.status !== 'waiting') return;
    this.status = 'sending';
    this._timer = setInterval(() => this._tick(), this.tickMs);
    this._startFile(0);
  }

  _startFile(f) {
    const file = this.files[f];
    const n = Math.ceil(file.size / this.cs);
    this.fileNo = f;
    this.cur = {
      f, file, n, next: 0, outstanding: new Map(), retryQ: [], retries: new Map(),
      acked: new Uint8Array(n), ackedCount: 0, hasher: new Sha256(), endSent: false, baseBytes: this.bytesDone,
    };
    this._pump();
  }

  _chunkLen(cur, i) { return i === cur.n - 1 ? cur.file.size - i * this.cs : this.cs; }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (!this._stopped && !this._paused && this.cur) {
        const cur = this.cur;
        if (cur.outstanding.size >= this.window) break;
        let idx, first = false;
        while (cur.retryQ.length && cur.acked[cur.retryQ[0]]) cur.retryQ.shift();
        if (cur.retryQ.length) idx = cur.retryQ.shift();
        else if (cur.next < cur.n) { idx = cur.next++; first = true; }
        else break;
        const entry = { sentAt: 0 };
        cur.outstanding.set(idx, entry);
        this.maxActive = Math.max(this.maxActive, cur.outstanding.size);
        const off = idx * this.cs;
        const data = new Uint8Array(await cur.file.slice(off, off + this._chunkLen(cur, idx)).arrayBuffer());
        if (first) cur.hasher.update(data); // first reads happen strictly in order
        if (this._stopped) break;
        await this.link.drain();
        if (this._stopped || this.cur !== cur) break;
        this.link.sendBinary(buildFrame(cur.f, idx, data));
        entry.sentAt = Date.now();
      }
    } catch (e) {
      this._fail('Read/send error: ' + (e?.message || e));
    } finally {
      this._pumping = false;
    }
    this._checkDone();
  }

  _onAck(m) {
    const cur = this.cur;
    if (!cur || m.f !== cur.f) return;
    const now = Date.now();
    for (const i of m.i) {
      if (!(i >= 0 && i < cur.n) || cur.acked[i]) continue;
      const e = cur.outstanding.get(i);
      cur.outstanding.delete(i);
      cur.acked[i] = 1;
      cur.ackedCount++;
      const len = this._chunkLen(cur, i);
      this.bytesDone += len;
      this._samples.push([now, this.bytesDone]);
      if (e && e.sentAt && !cur.retries.has(i)) this._rtt(now - e.sentAt); // Karn: skip retransmitted chunks
    }
    this._pump();
  }

  _rtt(s) {
    if (this.srtt === null) { this.srtt = s; this.rttvar = s / 2; }
    else { this.rttvar = 0.75 * this.rttvar + 0.25 * Math.abs(this.srtt - s); this.srtt = 0.875 * this.srtt + 0.125 * s; }
    this.rto = clamp(this.srtt + 4 * this.rttvar, this.timeoutMin, 30000);
  }

  _tick() {
    if (this._stopped) return;
    const cur = this.cur;
    if (cur && !this._paused) {
      const now = Date.now();
      let requeued = false;
      for (const [idx, e] of cur.outstanding) {
        if (!e.sentAt || now - e.sentAt <= this.rto) continue;
        const r = (cur.retries.get(idx) || 0) + 1;
        if (r > this.maxRetries) { this._fail(`Chunk ${idx} of "${cur.file.name}" was never acknowledged`); return; }
        cur.retries.set(idx, r);
        cur.outstanding.delete(idx);
        cur.retryQ.push(idx);
        this.retransmits++;
        requeued = true;
      }
      if (requeued) this._pump();
    }
    this._emitProgress();
  }

  _checkDone() {
    const cur = this.cur;
    if (!cur || cur.endSent || this._stopped) return;
    if (cur.ackedCount === cur.n && cur.next >= cur.n) {
      cur.endSent = true;
      this.status = 'verifying';
      this.link.sendControl({ t: 'fileEnd', id: this.id, f: cur.f, sha: cur.hasher.digest() });
      this._emitProgress();
    }
  }

  _onFileResult(m) {
    const cur = this.cur;
    if (!cur || m.f !== cur.f) return;
    if (!m.ok) { this._fail(`The receiver's SHA-256 check failed for "${cur.file.name}"`); return; }
    if (cur.f + 1 < this.files.length) {
      this.status = 'sending';
      this._startFile(cur.f + 1);
    } else {
      this.link.sendControl({ t: 'done', id: this.id });
      this._end('done');
    }
  }

  _fail(msg) {
    if (this._stopped) return;
    this.error = msg;
    this.link.sendControl({ t: 'scancel', id: this.id, reason: msg });
    this._end('failed');
  }

  _end(status) {
    if (this._stopped) return;
    this._stopped = true;
    clearInterval(this._timer);
    this.status = status;
    this._emitProgress();
    this.emit('end', { status, error: this.error });
  }

  stats() {
    const now = Date.now();
    while (this._samples.length > 1 && now - this._samples[0][0] > 3000) this._samples.shift();
    let speed = 0;
    if (this._samples.length > 1) {
      const a = this._samples[0], b = this._samples[this._samples.length - 1];
      if (b[0] > a[0]) speed = ((b[1] - a[1]) * 1000) / (b[0] - a[0]);
    }
    if (this.status === 'done' || this.status === 'paused') speed = this.status === 'done' ? speed : 0;
    return {
      role: 'send', id: this.id, status: this.status, error: this.error,
      fileIndex: this.fileNo, fileCount: this.files.length, fileName: this.files[this.fileNo]?.name ?? '',
      bytesDone: this.bytesDone, totalBytes: this.totalBytes,
      percent: this.totalBytes ? (this.bytesDone / this.totalBytes) * 100 : 100,
      speed, eta: speed > 0 ? (this.totalBytes - this.bytesDone) / speed : null,
      active: this.cur?.outstanding.size ?? 0, window: this.window,
      retransmits: this.retransmits, rto: Math.round(this.rto),
    };
  }

  _emitProgress() { this.emit('progress', this.stats()); }
}

// ---------------------------------------------------------------- Receiver

export class Receiver extends Emitter {
  constructor(link, offer, opts = {}) {
    super();
    const { ackDelay = 15, ackBatch = 32 } = opts;
    this.link = link;
    this.id = offer.id;
    this.cs = offer.cs;
    this.files = offer.files;
    this.ackDelay = ackDelay;
    this.ackBatch = ackBatch;
    this.status = 'offered';
    this.error = null;
    this.cur = null;
    this.makeSink = null;
    this.q = Promise.resolve();
    this.pending = [];
    this.pendingFile = 0;
    this.bytesDone = 0;
    this.totalBytes = this.files.reduce((s, f) => s + f.size, 0);
    this.corrupt = 0;
    this.duplicates = 0;
    this.fileNo = 0;
    this._samples = [];
    this._lastEmit = 0;
    this._stopped = false;
  }

  // makeSink(meta, fileNo) -> Promise<{ write(offset, u8), close() -> Promise<Blob>, abort?() }>
  accept(makeSink) {
    if (this.status !== 'offered') return;
    this.makeSink = makeSink;
    this.status = 'receiving';
    this.link.sendControl({ t: 'accept', id: this.id });
    this._emit(true);
  }

  reject() {
    if (this.status !== 'offered') return;
    this.link.sendControl({ t: 'reject', id: this.id });
    this._end('rejected');
  }

  cancel() {
    if (this._stopped) return;
    this.link.sendControl({ t: 'rcancel', id: this.id });
    this._end('cancelled');
  }

  onControl(m) {
    if (m.id !== this.id || this._stopped) return;
    if (m.t === 'fileEnd') this._chain(() => this._onFileEnd(m));
    else if (m.t === 'done') this._chain(() => { this._end('done'); });
    else if (m.t === 'scancel') this._end('cancelled-by-peer', m.reason);
  }

  onBinary(frame) {
    if (this._stopped || this.status === 'offered') return;
    this._chain(() => this._onChunk(frame));
  }

  _chain(fn) {
    this.q = this.q.then(() => (this._stopped ? undefined : fn())).catch((e) => this._fail(e?.message || String(e)));
  }

  async _open(f) {
    const meta = this.files[f];
    const n = Math.ceil(meta.size / this.cs);
    const sink = await this.makeSink(meta, f);
    this.cur = { f, meta, n, have: new Uint8Array(n), count: 0, sink, ended: false };
    this.fileNo = f;
  }

  async _onChunk(u8) {
    if (u8.length < HEADER) return;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (dv.getUint8(0) !== 1) return;
    const f = dv.getUint16(2), idx = dv.getUint32(4), len = dv.getUint32(8), crc = dv.getUint32(12);
    if (f >= this.files.length) return;
    if (!this.cur || this.cur.f !== f) {
      if (this.cur && !this.cur.ended) return; // chunk for a file we are not on
      await this._open(f);
    }
    const cur = this.cur;
    if (idx >= cur.n) { this.corrupt++; return; }
    const expected = idx === cur.n - 1 ? cur.meta.size - idx * this.cs : this.cs;
    if (len !== expected || u8.length !== HEADER + len) { this.corrupt++; return; }
    const data = u8.subarray(HEADER);
    if (crc32(data) !== crc) { this.corrupt++; return; } // no ACK, the sender will retransmit
    if (cur.have[idx]) { this.duplicates++; this._queueAck(f, idx); return; }
    await cur.sink.write(idx * this.cs, data);
    cur.have[idx] = 1;
    cur.count++;
    this.bytesDone += len;
    this._samples.push([Date.now(), this.bytesDone]);
    this._queueAck(f, idx);
    this._emit(false);
  }

  _queueAck(f, i) {
    if (this.pending.length && this.pendingFile !== f) this._flushAcks();
    this.pendingFile = f;
    this.pending.push(i);
    if (this.pending.length >= this.ackBatch) this._flushAcks();
    else if (!this._ackTimer) this._ackTimer = setTimeout(() => this._flushAcks(), this.ackDelay);
  }

  _flushAcks() {
    clearTimeout(this._ackTimer);
    this._ackTimer = null;
    if (!this.pending.length) return;
    const i = this.pending;
    this.pending = [];
    this.link.sendControl({ t: 'ack', id: this.id, f: this.pendingFile, i });
  }

  async _onFileEnd(m) {
    if (!this.cur || this.cur.f !== m.f) await this._open(m.f); // empty files never send a chunk
    const cur = this.cur;
    this._flushAcks();
    this.status = 'verifying';
    this._emit(true);
    let ok = cur.count === cur.n;
    let blob = null;
    try {
      blob = await cur.sink.close();
      if (ok) {
        const h = new Sha256();
        const step = 4 * 1024 * 1024;
        for (let o = 0; o < blob.size; o += step) h.update(new Uint8Array(await blob.slice(o, o + step).arrayBuffer()));
        ok = h.digest() === m.sha;
      }
    } catch (e) { ok = false; this.error = e?.message || String(e); }
    cur.ended = true;
    this.link.sendControl({ t: 'fileResult', id: this.id, f: m.f, ok });
    this.emit('file', { index: m.f, meta: cur.meta, blob, ok });
    if (!ok) { this._end('failed', this.error || `SHA-256 mismatch for "${cur.meta.name}"`); return; }
    this.status = 'receiving';
    this._emit(true);
  }

  _fail(msg) {
    if (this._stopped) return;
    this.link.sendControl({ t: 'rcancel', id: this.id, reason: msg });
    this._end('failed', msg);
  }

  _end(status, error) {
    if (this._stopped) return;
    this._stopped = true;
    clearTimeout(this._ackTimer);
    if (error) this.error = error;
    this.status = status;
    if (status !== 'done' && this.cur && !this.cur.ended) { try { this.cur.sink.abort?.(); } catch {} }
    this._emit(true);
    this.emit('end', { status, error: this.error });
  }

  stats() {
    const now = Date.now();
    while (this._samples.length > 1 && now - this._samples[0][0] > 3000) this._samples.shift();
    let speed = 0;
    if (this._samples.length > 1) {
      const a = this._samples[0], b = this._samples[this._samples.length - 1];
      if (b[0] > a[0]) speed = ((b[1] - a[1]) * 1000) / (b[0] - a[0]);
    }
    return {
      role: 'receive', id: this.id, status: this.status, error: this.error,
      fileIndex: this.fileNo, fileCount: this.files.length, fileName: this.files[this.fileNo]?.name ?? '',
      bytesDone: this.bytesDone, totalBytes: this.totalBytes,
      percent: this.totalBytes ? (this.bytesDone / this.totalBytes) * 100 : 100,
      speed, eta: speed > 0 ? (this.totalBytes - this.bytesDone) / speed : null,
      corrupt: this.corrupt, duplicates: this.duplicates,
    };
  }

  _emit(force) {
    const now = Date.now();
    if (!force && now - this._lastEmit < 120) return;
    this._lastEmit = now;
    this.emit('progress', this.stats());
  }
}

// ---------------------------------------------------------------- Peer (routing)

const TO_SENDER = new Set(['accept', 'reject', 'ack', 'fileResult', 'rcancel']);
const TO_RECEIVER = new Set(['fileEnd', 'done', 'scancel']);

export class Peer extends Emitter {
  constructor(link, opts = {}) {
    super();
    this.link = link;
    this.opts = opts;
    this.sender = null;
    this.receiver = null;
  }

  // files: array of Blob/File-like objects ({name,size,type,slice})
  send(files, { window } = {}) {
    if (this.sender && !this.sender._stopped) throw new Error('A transfer is already running');
    const s = new Sender(this.link, files, { ...this.opts, ...(window ? { window } : {}) });
    this.sender = s;
    s.start();
    return s;
  }

  handleControl(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'offer') {
      if (this.receiver && !this.receiver._stopped) {
        this.link.sendControl({ t: 'reject', id: m.id, reason: 'busy' });
        return;
      }
      if (!Array.isArray(m.files) || !Number.isInteger(m.cs) || m.cs < 1024 || m.cs > 8 * 1024 * 1024) return;
      this.receiver = new Receiver(this.link, m, this.opts);
      this.emit('incoming', this.receiver);
    } else if (TO_SENDER.has(m.t)) this.sender?.onControl(m);
    else if (TO_RECEIVER.has(m.t)) this.receiver?.onControl(m);
  }

  handleBinary(frame) { this.receiver?.onBinary(frame); }

  // call when the underlying connection dropped
  connectionLost() {
    this.sender?._fail('Connection lost');
    this.receiver?._fail('Connection lost');
  }
}
