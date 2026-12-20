// Where received files are written, and the small local history.
// Files never touch a server. Large files are streamed to disk, not held in RAM, whenever the browser allows it:
//   1. File System Access API (Chrome/Edge desktop): the user picks the file/folder, chunks are written at their byte offsets.
//   2. Origin Private File System: temporary on-disk file, then handed to the browser's download.
//   3. Memory: last resort (small files only).

export const safeName = (n) => {
  let s = String(n ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 180);
  return s || 'file';
};

export const canPick = () => typeof window.showSaveFilePicker === 'function' && typeof window.showDirectoryPicker === 'function';

class WritableSink {
  constructor(handle, writable, kind) { this.handle = handle; this.w = writable; this.kind = kind; }
  async write(offset, data) { await this.w.write({ type: 'write', position: offset, data }); }
  async close() { await this.w.close(); return this.handle.getFile(); }
  async abort() { try { await this.w.abort(); } catch { /* already closed */ } }
}

class MemorySink {
  constructor(type) { this.parts = new Map(); this.type = type; this.kind = 'memory'; }
  async write(offset, data) { this.parts.set(offset, data.slice()); }
  async close() { return new Blob([...this.parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]), { type: this.type }); }
}

async function uniqueName(dir, name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? name : `${stem} (${i})${ext}`;
    try { await dir.getFileHandle(candidate); } catch (e) { if (e.name === 'NotFoundError') return candidate; throw e; }
  }
  return `${stem}-${Date.now()}${ext}`;
}

// MUST be called directly from the click handler that accepts the transfer (pickers need a user gesture).
// Returns { makeSink(meta, index), mode } or null if the user cancelled the picker.
export async function prepareSinks(files, { ask = true } = {}) {
  if (ask && canPick()) {
    try {
      if (files.length === 1) {
        const handle = await window.showSaveFilePicker({ suggestedName: safeName(files[0].name) });
        return {
          mode: 'picker',
          makeSink: async () => new WritableSink(handle, await handle.createWritable(), 'picker'),
        };
      }
      const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      return {
        mode: 'picker',
        makeSink: async (meta) => {
          const handle = await dir.getFileHandle(await uniqueName(dir, safeName(meta.name)), { create: true });
          return new WritableSink(handle, await handle.createWritable(), 'picker');
        },
      };
    } catch (e) {
      if (e.name === 'AbortError') return null;
      console.warn('picker failed, falling back', e);
    }
  }
  return {
    mode: 'download',
    makeSink: async (meta, index) => {
      try {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(`ls-${Date.now()}-${index}`, { create: true });
        return new WritableSink(handle, await handle.createWritable(), 'opfs');
      } catch (e) {
        console.warn('OPFS not available, using memory', e);
        if (meta.size > 1.5 * 1024 ** 3) throw new Error('This browser cannot store a file this large. Use Chrome or Edge on a computer.');
        return new MemorySink(meta.type);
      }
    },
  };
}

export async function cleanupTemp() {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) if (name.startsWith('ls-')) await root.removeEntry(name).catch(() => {});
  } catch { /* unsupported */ }
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName(name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---- history (metadata only, stays in this browser)
const HKEY = 'localshare.history.v1';
export const loadHistory = () => { try { return JSON.parse(localStorage.getItem(HKEY)) || []; } catch { return []; } };
export function addHistory(entry) {
  const all = [entry, ...loadHistory()].slice(0, 100);
  try { localStorage.setItem(HKEY, JSON.stringify(all)); } catch { /* storage full or blocked */ }
  return all;
}
export function clearHistory() { try { localStorage.removeItem(HKEY); } catch { /* ignore */ } }
