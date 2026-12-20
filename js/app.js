import { Peer, MIN_WINDOW, MAX_WINDOW, CHUNK_SIZE } from './engine.js';
import { createOffer, acceptOffer, applyAnswer, whenOpen, DataChannelLink, renderQr, scanQr } from './pairing.js';
import { prepareSinks, cleanupTemp, downloadBlob, canPick, addHistory, loadHistory, clearHistory, safeName } from './storage.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ formatting
const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (s == null || !Number.isFinite(s)) return '—';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
};
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
};
const clean = (s, max = 60) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

// ------------------------------------------------------------ device name
function defaultName() {
  const ua = navigator.userAgent;
  let kind = 'Device';
  if (/Android/i.test(ua)) kind = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/iPhone/i.test(ua)) kind = 'iPhone';
  else if (/iPad/i.test(ua)) kind = 'iPad';
  else if (/Windows/i.test(ua)) kind = 'Windows PC';
  else if (/Mac/i.test(ua)) kind = 'Mac';
  else if (/Linux|X11/i.test(ua)) kind = 'Linux PC';
  return kind;
}
const nameInput = $('deviceName');
nameInput.value = localStorage.getItem('localshare.name') || defaultName();
nameInput.addEventListener('change', () => {
  nameInput.value = clean(nameInput.value, 40) || defaultName();
  localStorage.setItem('localshare.name', nameInput.value);
});
const myName = () => clean(nameInput.value, 40) || defaultName();

// ------------------------------------------------------------ views
const views = ['viewHome', 'viewHost', 'viewJoin', 'viewConnected'];
function show(id) { for (const v of views) $(v).hidden = v !== id; }
function setStatus(text, on = false) { const s = $('status'); s.textContent = text; s.classList.toggle('on', on); }
function setMsg(id, text, kind = '') { const n = $(id); n.textContent = text; n.className = 'note ' + kind; }

// ------------------------------------------------------------ connection state
let session = null; // { pc, dc, link, peer, peerName, peerPlatform }
let pending = null; // handshake in progress
let wakeLock = null;

function resetPending() {
  if (pending) { try { pending.pc.close(); } catch { /* ignore */ } }
  pending = null;
}

async function goHome() {
  resetPending();
  show('viewHome');
  setStatus('Not connected');
}

// ---- host (device that shows the first QR)
$('btnHost').addEventListener('click', async () => {
  show('viewHost');
  setMsg('hostMsg', 'Preparing connection…');
  $('hostQr').replaceChildren();
  $('hostCode').value = '';
  $('replyInput').value = '';
  try {
    resetPending();
    pending = await createOffer();
    $('hostCode').value = pending.code;
    const mods = renderQr($('hostQr'), pending.code);
    setMsg('hostQrNote', mods > 100 ? 'If scanning is difficult, use Copy code instead.' : '');
    setMsg('hostMsg', '');
  } catch (e) {
    setMsg('hostMsg', 'Could not start: ' + e.message, 'err');
  }
});
$('copyHost').addEventListener('click', () => copy($('hostCode').value, 'copyHost'));
$('cancelHost').addEventListener('click', goHome);

async function copy(text, btnId) {
  try { await navigator.clipboard.writeText(text); }
  catch { const t = $(btnId === 'copyHost' ? 'hostCode' : 'joinCode'); t.select(); document.execCommand?.('copy'); }
  const b = $(btnId), old = b.textContent;
  b.textContent = 'Copied';
  setTimeout(() => { b.textContent = old; }, 1200);
}

async function hostFinish(code) {
  if (!pending) return;
  setMsg('hostMsg', 'Connecting…');
  $('btnConnectHost').disabled = true;
  try {
    await applyAnswer(pending.pc, code);
    const { pc, dc } = pending;
    await whenOpen(dc);
    pending = null;
    startSession(pc, dc);
  } catch (e) {
    setMsg('hostMsg', e.message, 'err');
  } finally { $('btnConnectHost').disabled = false; }
}
$('btnConnectHost').addEventListener('click', () => {
  const v = $('replyInput').value.trim();
  if (!v) return setMsg('hostMsg', 'Paste or scan the reply code first.', 'err');
  hostFinish(v);
});
$('scanReply').addEventListener('click', async () => {
  const text = await scanDialog();
  if (text) { $('replyInput').value = text; hostFinish(text); }
});

// ---- joiner (device that scans)
$('btnJoin').addEventListener('click', () => {
  show('viewJoin');
  $('joinStep1').hidden = false;
  $('joinStep2').hidden = true;
  $('offerInput').value = '';
  setMsg('joinMsg', '');
});
$('cancelJoin').addEventListener('click', goHome);
$('cancelJoin2').addEventListener('click', goHome);
$('copyJoin').addEventListener('click', () => copy($('joinCode').value, 'copyJoin'));
$('scanOffer').addEventListener('click', async () => {
  const text = await scanDialog();
  if (text) { $('offerInput').value = text; joinStart(text); }
});
$('btnUseOffer').addEventListener('click', () => {
  const v = $('offerInput').value.trim();
  if (!v) return setMsg('joinMsg', 'Paste or scan the code first.', 'err');
  joinStart(v);
});

async function joinStart(code) {
  setMsg('joinMsg', 'Preparing reply…');
  try {
    resetPending();
    const r = await acceptOffer(code);
    pending = r;
    $('joinStep1').hidden = true;
    $('joinStep2').hidden = false;
    $('joinCode').value = r.code;
    const mods = renderQr($('joinQr'), r.code);
    setMsg('joinQrNote', mods > 100 ? 'If scanning is difficult, use Copy code instead.' : '');
    setMsg('joinMsg', '');
    const dc = await r.channel;
    await whenOpen(dc);
    const pc = r.pc;
    pending = null;
    startSession(pc, dc);
  } catch (e) {
    setMsg('joinMsg', e.message, 'err');
    $('joinStep1').hidden = false;
    $('joinStep2').hidden = true;
  }
}

// ---- camera scanning dialog
async function scanDialog() {
  const dlg = $('scanner');
  setMsg('scanMsg', 'Point the camera at the QR code.');
  dlg.showModal();
  const s = scanQr($('scanVideo'));
  const cancel = () => s.stop();
  $('scanCancel').onclick = cancel;
  try {
    return await s.promise;
  } catch (e) {
    if (e.message !== 'cancelled') {
      const denied = e.name === 'NotAllowedError' || e.name === 'SecurityError';
      alert(denied ? 'Camera permission was denied. You can paste the code instead.' : (e.message || 'Camera not available. You can paste the code instead.'));
    }
    return null;
  } finally {
    s.stop();
    dlg.close();
  }
}

// ------------------------------------------------------------ session
function startSession(pc, dc) {
  const peer = new Peer(null, { });
  const link = new DataChannelLink(pc, dc, {
    onControl: (m) => {
      if (m?.t === 'hello') {
        session.peerName = clean(m.name, 40) || 'Other device';
        session.peerPlatform = clean(m.platform, 40);
        $('peerName').textContent = session.peerName;
        $('peerInfo').textContent = session.peerPlatform;
        setStatus('Connected · ' + session.peerName, true);
      } else peer.handleControl(m);
    },
    onBinary: (f) => peer.handleBinary(f),
    onClose: () => onDisconnected(),
  });
  peer.link = link;
  session = { pc, dc, link, peer, peerName: 'Other device', peerPlatform: '', closed: false };
  pc.addEventListener('connectionstatechange', () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
      // "disconnected" can recover on its own, give it a moment
      setTimeout(() => { if (session && session.pc === pc && pc.connectionState !== 'connected') onDisconnected(); }, pc.connectionState === 'disconnected' ? 6000 : 0);
    }
  });
  peer.on('incoming', onIncoming);
  link.sendControl({ t: 'hello', v: 1, name: myName(), platform: defaultName() });
  show('viewConnected');
  $('peerName').textContent = session.peerName;
  $('peerInfo').textContent = '';
  setStatus('Connected', true);
  selected = [];
  renderFiles();
}

function onDisconnected() {
  if (!session || session.closed) return;
  session.closed = true;
  session.peer.connectionLost();
  try { session.pc.close(); } catch { /* ignore */ }
  session = null;
  releaseWake();
  show('viewHome');
  setStatus('Not connected');
  setMsg('homeNote', 'The connection ended. Start a new one to continue.', 'err');
}
$('btnDisconnect').addEventListener('click', () => {
  if (session && (busySending() || busyReceiving()) && !confirm('A transfer is running. Disconnect anyway?')) return;
  onDisconnected();
  setMsg('homeNote', '');
});

const busySending = () => session?.peer.sender && !session.peer.sender._stopped;
const busyReceiving = () => session?.peer.receiver && !session.peer.receiver._stopped;

// ------------------------------------------------------------ sending
let selected = [];
const drop = $('drop'), fileInput = $('fileInput');
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { addFiles([...fileInput.files]); fileInput.value = ''; });
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => addFiles([...(e.dataTransfer?.files || [])]));

function addFiles(files) {
  for (const f of files) {
    if (!selected.some((s) => s.name === f.name && s.size === f.size && s.lastModified === f.lastModified)) selected.push(f);
  }
  renderFiles();
}
function renderFiles() {
  const ul = $('fileList');
  ul.replaceChildren(...selected.map((f, i) => el('li', {},
    el('span', { class: 'name', title: f.name }, f.name),
    el('span', { class: 'size' }, fmtBytes(f.size)),
    el('button', { class: 'ghost small', 'aria-label': 'Remove ' + f.name, onclick: () => { selected.splice(i, 1); renderFiles(); } }, '✕'))));
  const total = selected.reduce((s, f) => s + f.size, 0);
  const sum = $('sendSummary');
  sum.hidden = !selected.length;
  sum.textContent = selected.length ? `To ${session?.peerName ?? 'other device'} · ${selected.length} file${selected.length > 1 ? 's' : ''} · ${fmtBytes(total)}` : '';
  $('btnSend').disabled = !selected.length || busySending();
}

const win = $('winRange');
win.min = MIN_WINDOW; win.max = MAX_WINDOW;
win.value = localStorage.getItem('localshare.window') || 25;
function updWin() {
  $('winVal').textContent = win.value;
  $('winMem').textContent = `(${((win.value * CHUNK_SIZE) / 1048576).toFixed(1)} MiB in flight)`;
  localStorage.setItem('localshare.window', win.value);
  if (busySending()) session.peer.sender.setWindow(+win.value);
}
win.addEventListener('input', updWin);
updWin();

$('btnSend').addEventListener('click', () => {
  if (!session || !selected.length || busySending()) return;
  const files = selected.slice();
  const sender = session.peer.send(files, { window: +win.value });
  const started = Date.now();
  const peerName = session.peerName;
  const panel = $('sendPanel');
  panel.hidden = false;
  const ui = makePanel(panel, 'Sending', {
    onPause: () => sender.status === 'paused' ? sender.resume() : sender.pause(),
    onCancel: () => sender.cancel(),
  });
  sender.on('progress', (st) => ui.update(st));
  sender.on('end', ({ status, error }) => {
    ui.finish(status, error);
    const ok = status === 'done';
    pushHistory({
      dir: 'sent', names: files.map((f) => f.name), size: files.reduce((s, f) => s + f.size, 0), peer: peerName,
      ok, note: ok ? '' : (error || status), ms: Date.now() - started, when: Date.now(),
    });
    selected = [];
    renderFiles();
    updateWake();
  });
  updateWake();
  renderFiles();
});

// ------------------------------------------------------------ receiving
let incomingReceiver = null;
function onIncoming(receiver) {
  incomingReceiver = receiver;
  const dlg = $('incoming');
  $('inFrom').textContent = session?.peerName ?? 'Another device';
  const list = $('inFiles');
  const shown = receiver.files.slice(0, 8);
  list.replaceChildren(...shown.map((f) => el('li', {},
    el('span', { class: 'name', title: f.name }, clean(f.name, 120)),
    el('span', { class: 'size' }, `${fmtBytes(f.size)}${f.type ? ' · ' + clean(f.type, 30) : ''}`))));
  if (receiver.files.length > shown.length) list.append(el('li', {}, el('span', { class: 'name' }, `+ ${receiver.files.length - shown.length} more`)));
  $('inTotal').textContent = `${receiver.files.length} file${receiver.files.length > 1 ? 's' : ''} · ${fmtBytes(receiver.totalBytes)}`;
  const canStream = canPick();
  $('inAccept').textContent = canStream ? 'Accept and choose where to save' : 'Accept';
  setMsg('inNote', canStream ? '' : 'Files will be saved to your browser\'s downloads when each one is complete.');
  receiver.on('end', ({ status }) => { if (incomingReceiver === receiver && dlg.open && status !== 'receiving') { dlg.close(); incomingReceiver = null; } });
  if (!dlg.open) dlg.showModal();
}

$('inReject').addEventListener('click', () => {
  incomingReceiver?.reject();
  incomingReceiver = null;
  $('incoming').close();
});
$('incoming').addEventListener('cancel', (e) => { e.preventDefault(); $('inReject').click(); });

$('inAccept').addEventListener('click', async () => {
  const r = incomingReceiver;
  if (!r) return;
  let sinks;
  try {
    sinks = await prepareSinks(r.files, { ask: localStorage.getItem('localshare.ask') !== 'no' });
  } catch (e) { setMsg('inNote', e.message, 'err'); return; }
  if (!sinks) return; // picker cancelled: keep the dialog open
  incomingReceiver = null;
  $('incoming').close();
  runReceive(r, sinks);
});

function runReceive(receiver, sinks) {
  const started = Date.now();
  const peerName = session?.peerName ?? 'Other device';
  const panel = $('recvPanel');
  panel.hidden = false;
  const ui = makePanel(panel, 'Receiving', { onCancel: () => receiver.cancel() });
  const doneFiles = [];
  receiver.on('progress', (st) => ui.update(st));
  receiver.on('file', ({ meta, blob, ok }) => {
    if (ok && blob) {
      doneFiles.push(meta.name);
      if (sinks.mode === 'download') downloadBlob(blob, meta.name);
      ui.addFile(meta, blob, sinks.mode);
    }
  });
  receiver.on('end', ({ status, error }) => {
    ui.finish(status, error);
    pushHistory({
      dir: 'received', names: receiver.files.map((f) => f.name), size: receiver.totalBytes, peer: peerName,
      ok: status === 'done', note: status === 'done' ? '' : (error || status), ms: Date.now() - started, when: Date.now(),
    });
    updateWake();
  });
  receiver.accept(sinks.makeSink);
  updateWake();
}

// ------------------------------------------------------------ transfer panel
function makePanel(root, title, { onPause, onCancel }) {
  const stat = (label) => { const b = el('b', {}, '—'); return [el('div', {}, label, b), b]; };
  const name = el('div', { class: 'fname' }, '');
  const bar = el('div', { class: 'bar' }, el('i'));
  const [dPct, vPct] = stat('Progress');
  const [dSpeed, vSpeed] = stat('Speed');
  const [dEta, vEta] = stat('Time left');
  const [dWin, vWin] = stat('Active window');
  const [dRe, vRe] = stat('Retransmissions');
  const [dSt, vSt] = stat('Status');
  const stats = el('div', { class: 'stats' }, dPct, dSpeed, dEta, ...(title === 'Sending' ? [dWin, dRe] : []), dSt);
  const pauseBtn = onPause ? el('button', { onclick: onPause }, 'Pause') : null;
  const cancelBtn = el('button', { class: 'danger', onclick: onCancel }, 'Cancel');
  const note = el('p', { class: 'note' });
  const files = el('ul', { class: 'files' });
  const h = el('h2', {}, title);
  root.replaceChildren(h, name, bar, stats, el('div', { class: 'row' }, ...(pauseBtn ? [pauseBtn] : []), cancelBtn), note, files);
  let finished = false;
  const label = { waiting: 'Waiting for the other device to accept', sending: 'Transferring', receiving: 'Transferring', verifying: 'Verifying SHA-256', paused: 'Paused',
    offered: 'Waiting' };
  return {
    update(s) {
      if (finished) return;
      name.textContent = (s.fileCount > 1 ? `File ${s.fileIndex + 1} of ${s.fileCount}: ` : '') + s.fileName;
      bar.firstChild.style.width = Math.min(100, s.percent).toFixed(1) + '%';
      vPct.textContent = `${s.percent.toFixed(1)}% · ${fmtBytes(s.bytesDone)} / ${fmtBytes(s.totalBytes)}`;
      vSpeed.textContent = s.speed ? fmtBytes(s.speed) + '/s' : '—';
      vEta.textContent = fmtTime(s.eta);
      if (s.role === 'send') { vWin.textContent = `${s.active}/${s.window}`; vRe.textContent = String(s.retransmits); }
      vSt.textContent = label[s.status] || s.status;
      if (pauseBtn) { pauseBtn.textContent = s.status === 'paused' ? 'Resume' : 'Pause'; pauseBtn.disabled = !['sending', 'paused'].includes(s.status); }
      if (s.role === 'receive' && (s.corrupt || s.duplicates)) note.textContent = `Rejected ${s.corrupt} damaged and ${s.duplicates} duplicate chunks (handled automatically).`;
    },
    addFile(meta, blob, mode) {
      const li = el('li', {}, el('span', { class: 'name', title: meta.name }, safeName(meta.name)),
        el('span', { class: 'size' }, fmtBytes(meta.size) + ' · ', el('span', { class: 'tag-ok' }, mode === 'picker' ? 'saved ✓' : 'verified ✓')));
      if (mode === 'download') li.append(el('button', { class: 'small', onclick: () => downloadBlob(blob, meta.name) }, 'Save again'));
      files.append(li);
    },
    finish(status, error) {
      finished = true;
      pauseBtn?.remove();
      cancelBtn.remove();
      const ok = status === 'done';
      bar.classList.add(ok ? 'done' : 'bad');
      if (ok) bar.firstChild.style.width = '100%';
      vSt.textContent = ok ? 'Complete, SHA-256 verified' : ({ cancelled: 'Cancelled', rejected: 'Rejected by the other device', 'cancelled-by-peer': 'Cancelled by the other device', failed: 'Failed' }[status] || status);
      vEta.textContent = '—';
      vSpeed.textContent = '—';
      if (error) { note.textContent = error; note.className = 'note err'; }
    },
  };
}

// ------------------------------------------------------------ keep the screen awake while transferring
async function updateWake() {
  const active = busySending() || busyReceiving();
  if (active && !wakeLock && 'wakeLock' in navigator) {
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch { /* not allowed */ }
  } else if (!active) releaseWake();
}
function releaseWake() { wakeLock?.release?.().catch(() => {}); wakeLock = null; }
window.addEventListener('beforeunload', (e) => { if (busySending() || busyReceiving()) { e.preventDefault(); e.returnValue = ''; } });

// ------------------------------------------------------------ history
function pushHistory(entry) { renderHistory(addHistory(entry)); }
function renderHistory(items = loadHistory()) {
  const ul = $('history');
  if (!items.length) { ul.replaceChildren(el('li', {}, el('span', { class: 'muted' }, 'Nothing yet.'))); return; }
  ul.replaceChildren(...items.map((h) => {
    const names = h.names.length > 1 ? `${h.names[0]} +${h.names.length - 1} more` : h.names[0];
    return el('li', {},
      el('span', { class: 'name', title: h.names.join(', ') }, `${h.dir === 'sent' ? '↑' : '↓'} ${clean(names, 80)}`),
      el('span', { class: 'size' }, fmtBytes(h.size)),
      el('span', { class: 'meta' },
        `${h.dir === 'sent' ? 'To' : 'From'} ${clean(h.peer, 40)} · ${new Date(h.when).toLocaleString()} · ${fmtTime(h.ms / 1000)} · `,
        el('span', { class: h.ok ? 'tag-ok' : 'tag-bad' }, h.ok ? 'Success' : 'Failed' + (h.note ? ` (${clean(h.note, 80)})` : ''))));
  }));
}
$('clearHistory').addEventListener('click', () => { clearHistory(); renderHistory(); });
renderHistory();

// ------------------------------------------------------------ PWA: offline + install
const netState = $('netState');
const updNet = () => { netState.textContent = navigator.onLine ? 'Online (not needed for transfers)' : 'Offline: transfers still work'; };
addEventListener('online', updNet); addEventListener('offline', updNet); updNet();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => {
    navigator.serviceWorker.ready.then(() => { $('homeNote').textContent ||= 'Ready to work offline.'; });
  }).catch(() => {});
}
let deferredInstall = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; $('installBtn').hidden = false; });
$('installBtn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $('installBtn').hidden = true;
});
addEventListener('appinstalled', () => { $('installBtn').hidden = true; });

if (!window.RTCPeerConnection) setMsg('homeNote', 'This browser does not support WebRTC, so LocalShare cannot run here.', 'err');
cleanupTemp();

// test hook (used by the automated browser test)
window.__localshare = { get session() { return session; }, setAsk(v) { localStorage.setItem('localshare.ask', v ? 'yes' : 'no'); } };
