// Serverless WebRTC pairing.
// Two devices exchange one "offer" code and one "answer" code (as QR or copy/paste text).
// No signalling server, no STUN: only local (host) ICE candidates are used, so this works with no internet.

import { fragments, Reassembler } from './engine.js';

const RTC_CONFIG = { iceServers: [], iceCandidatePoolSize: 0 };

// ---------------------------------------------------------------- code encoding

const te = new TextEncoder();
const td = new TextDecoder();

function b64uEncode(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const s = atob(str);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

async function pipe(u8, stream) {
  const w = stream.writable.getWriter();
  w.write(u8);
  w.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

// Keep the code short: drop TCP candidates and IPv6 link-local ones, which are of no use here.
function filterSdp(sdp) {
  const lines = sdp.split(/\r?\n/).filter((l) => {
    if (!l.startsWith('a=candidate:')) return l.length > 0;
    if (/ tcp /i.test(l)) return false;
    if (/ fe80:/i.test(l)) return false;
    return true;
  });
  return lines.join('\r\n') + '\r\n';
}

export async function encodeSignal(desc) {
  const raw = te.encode(JSON.stringify({ t: desc.type === 'offer' ? 'o' : 'a', s: filterSdp(desc.sdp) }));
  if (typeof CompressionStream !== 'undefined') return 'LS1.' + b64uEncode(await pipe(raw, new CompressionStream('deflate-raw')));
  return 'LS0.' + b64uEncode(raw);
}

export async function decodeSignal(code) {
  const m = String(code).trim().replace(/\s+/g, '').match(/^LS([01])\.([A-Za-z0-9_-]+)$/);
  if (!m) throw new Error('That is not a LocalShare code. Copy the whole code, it starts with "LS1."');
  let u8 = b64uDecode(m[2]);
  if (m[1] === '1') {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot read compressed codes. Update your browser.');
    u8 = await pipe(u8, new DecompressionStream('deflate-raw'));
  }
  const o = JSON.parse(td.decode(u8));
  if (!o || typeof o.s !== 'string' || (o.t !== 'o' && o.t !== 'a')) throw new Error('The code is damaged. Copy it again.');
  return { type: o.t === 'o' ? 'offer' : 'answer', sdp: o.s };
}

function gathered(pc, ms = 5000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', h); resolve(); };
    const h = () => { if (pc.iceGatheringState === 'complete') done(); };
    const t = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', h);
  });
}

// ---------------------------------------------------------------- handshake

// A: start a connection and get an offer code to show
export async function createOffer() {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const dc = pc.createDataChannel('localshare', { ordered: true });
  await pc.setLocalDescription(await pc.createOffer());
  await gathered(pc);
  return { pc, dc, code: await encodeSignal(pc.localDescription) };
}

// B: read A's offer code, produce an answer code to show
export async function acceptOffer(offerCode) {
  const offer = await decodeSignal(offerCode);
  if (offer.type !== 'offer') throw new Error('That is a reply code. Paste the first device\'s code here.');
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const channel = new Promise((resolve) => { pc.ondatachannel = (e) => resolve(e.channel); });
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  await gathered(pc);
  return { pc, channel, code: await encodeSignal(pc.localDescription) };
}

// A: apply B's answer code
export async function applyAnswer(pc, answerCode) {
  const answer = await decodeSignal(answerCode);
  if (answer.type !== 'answer') throw new Error('That is the first code. Paste the other device\'s reply code here.');
  await pc.setRemoteDescription(answer);
}

export function whenOpen(dc, ms = 30000) {
  return new Promise((resolve, reject) => {
    if (dc.readyState === 'open') return resolve(dc);
    const t = setTimeout(() => reject(new Error(
      'Could not connect. Both devices must be on the same Wi-Fi, and the router must not isolate devices ("AP/client isolation").')), ms);
    dc.addEventListener('open', () => { clearTimeout(t); resolve(dc); }, { once: true });
    dc.addEventListener('close', () => { clearTimeout(t); reject(new Error('The connection closed before it was ready.')); }, { once: true });
  });
}

// ---------------------------------------------------------------- link used by the transfer engine

const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 2 * 1024 * 1024;

export class DataChannelLink {
  constructor(pc, dc, { onControl, onBinary, onClose }) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    const max = pc.sctp?.maxMessageSize || 65536;
    this.maxFragment = Math.max(1024, Math.min(60 * 1024, max - 1));
    this.re = new Reassembler();
    dc.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try { onControl(JSON.parse(e.data)); } catch { /* ignore garbage */ }
      } else {
        const frame = this.re.push(e.data);
        if (frame) onBinary(frame);
      }
    };
    dc.onclose = () => onClose?.();
    dc.onerror = () => onClose?.();
  }

  get open() { return this.dc.readyState === 'open'; }

  sendControl(obj) { if (this.open) this.dc.send(JSON.stringify(obj)); }

  sendBinary(u8) {
    if (!this.open) return;
    for (const m of fragments(u8, this.maxFragment)) this.dc.send(m);
  }

  drain() {
    const dc = this.dc;
    if (dc.readyState !== 'open' || dc.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); resolve(); };
      dc.addEventListener('bufferedamountlow', done);
      dc.addEventListener('close', done);
    });
  }
}

// ---------------------------------------------------------------- QR

export function renderQr(el, text) {
  // eslint-disable-next-line no-undef
  const qr = qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  el.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  return qr.getModuleCount();
}

// Opens the camera and resolves with the first QR text found. Call stop() to abort.
export function scanQr(video) {
  let stream = null;
  let stopped = false;
  let raf = 0;
  const stop = () => {
    stopped = true;
    cancelAnimationFrame(raf);
    stream?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  };
  const promise = (async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is not available in this browser.');
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    if (stopped) { stop(); throw new Error('cancelled'); }
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    await video.play();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return new Promise((resolve, reject) => {
      let last = 0;
      const loop = (ts) => {
        if (stopped) return reject(new Error('cancelled'));
        raf = requestAnimationFrame(loop);
        if (ts - last < 120 || video.readyState < 2 || !video.videoWidth) return;
        last = ts;
        const scale = Math.min(1, 900 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        // eslint-disable-next-line no-undef
        const res = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (res?.data) { stop(); resolve(res.data); }
      };
      raf = requestAnimationFrame(loop);
    });
  })();
  return { promise, stop };
}
