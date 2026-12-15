'use strict';
/*
 * Live Note Link — share Obsidian notes as live, read-only links.
 * Each shared note is stored in a secret GitHub Gist that is updated
 * a few seconds after every save. Readers open it through a small viewer
 * page (index.html) hosted on GitHub Pages. No build step needed.
 */
const { Plugin, PluginSettingTab, Setting, Notice, Modal, requestUrl, TFile, TFolder, MarkdownView } = require('obsidian');

const DEFAULT_SETTINGS = { token: '', viewerUrl: 'https://aljododlover-collab.github.io/notes-viewer/', delaySeconds: 2, shares: {}, folderShares: {}, excludeFolders: '' };
const GIST_FILE = 'note.md';
const INDEX_FILE = '_index.json';
const MAX_FOLDER_NOTES = 299; // a gist shows at most 300 files; one is the index
const EMPTY_NOTE = '_(ملاحظة فارغة)_';

function hashText(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16) + ':' + str.length;
}

class ConfirmModal extends Modal {
  constructor(app, text, confirmText, onConfirm) {
    super(app);
    this.text = text; this.confirmText = confirmText; this.onConfirm = onConfirm;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('p', { text: this.text });
    const row = contentEl.createDiv({ cls: 'lnl-modal-buttons' });
    row.createEl('button', { text: 'إلغاء' }).addEventListener('click', () => this.close());
    const ok = row.createEl('button', { text: this.confirmText, cls: 'mod-warning' });
    ok.addEventListener('click', () => { this.close(); this.onConfirm(); });
  }
  onClose() { this.contentEl.empty(); }
}

module.exports = class LiveNoteLink extends Plugin {
  async onload() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    if (!this.settings.shares || typeof this.settings.shares !== 'object') this.settings.shares = {};
    if (!this.settings.folderShares || typeof this.settings.folderShares !== 'object') this.settings.folderShares = {};
    this.timers = new Map();
    this.ftimers = new Map();   // folder shares: debounce timers
    this.fInFlight = new Set();
    this.fPending = new Set();
    this.dirty = new Set();     // notes typed in but maybe not saved yet
    this.inFlight = new Set();
    this.pending = new Set();

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('lnl-status');
    this.statusEl.setAttr('aria-label', 'اضغط لنسخ الرابط');
    this.statusEl.addEventListener('click', () => {
      const f = this.activeMd();
      if (f && this.getShare(f)) this.copyLink(f);
    });

    this.addSettingTab(new LNLSettingTab(this.app, this));

    this.addRibbonIcon('radio', 'Live Note Link: نشر أو نسخ الرابط', () => {
      const f = this.activeMd();
      if (!f) { new Notice('افتح ملاحظة أولاً'); return; }
      if (this.getShare(f)) this.copyLink(f); else this.publish(f);
    });

    const cmd = (id, name, cond, run) => this.addCommand({
      id, name,
      checkCallback: (checking) => {
        const f = this.activeMd();
        if (!f || !cond(f)) return false;
        if (!checking) run(f);
        return true;
      }
    });
    cmd('publish', 'نشر الملاحظة الحالية كرابط مباشر', f => !this.getShare(f), f => this.publish(f));
    cmd('copy-link', 'نسخ رابط الملاحظة', f => !!this.getShare(f), f => this.copyLink(f));
    cmd('sync-now', 'تحديث الرابط الآن', f => !!this.getShare(f), f => this.sync(f, true));
    cmd('pause', 'إيقاف التحديث المباشر مؤقتاً', f => { const s = this.getShare(f); return !!s && !s.paused; }, f => this.setPaused(f, true));
    cmd('resume', 'استئناف التحديث المباشر', f => { const s = this.getShare(f); return !!s && s.paused; }, f => this.setPaused(f, false));
    cmd('unpublish', 'إلغاء نشر الملاحظة وحذف الرابط', f => !!this.getShare(f), f => this.confirmUnpublish(f));

    // Whole vault (the vault root can't be long-pressed in the file list, so it gets commands)
    const vcmd = (id, name, cond, run) => this.addCommand({
      id, name,
      checkCallback: (checking) => { if (!cond()) return false; if (!checking) run(); return true; }
    });
    vcmd('publish-vault', 'نشر الخزنة كاملة كرابط مباشر', () => !this.settings.folderShares['/'], () => this.confirmPublishFolder('/'));
    vcmd('copy-vault-link', 'نسخ رابط الخزنة', () => !!this.settings.folderShares['/'], () => this.copyFolderLink('/'));
    vcmd('sync-vault', 'تحديث رابط الخزنة الآن', () => !!this.settings.folderShares['/'], () => this.fsync('/', true));
    vcmd('unpublish-vault', 'إلغاء نشر الخزنة', () => !!this.settings.folderShares['/'], () => this.confirmUnpublishFolder('/'));

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFolder) {
        const key = file.isRoot() ? '/' : file.path;
        const fs = this.settings.folderShares[key];
        if (!fs) {
          menu.addItem(i => i.setTitle(key === '/' ? 'نشر الخزنة كاملة كرابط مباشر' : 'نشر المجلد كرابط مباشر')
            .setIcon('radio').onClick(() => this.confirmPublishFolder(key)));
          return;
        }
        menu.addItem(i => i.setTitle('نسخ رابط المجلد').setIcon('link').onClick(() => this.copyFolderLink(key)));
        menu.addItem(i => i.setTitle(fs.paused ? 'استئناف التحديث المباشر' : 'إيقاف التحديث مؤقتاً')
          .setIcon(fs.paused ? 'play' : 'pause').onClick(() => this.setFolderPaused(key, !fs.paused)));
        menu.addItem(i => i.setTitle('إلغاء نشر المجلد').setIcon('trash').onClick(() => this.confirmUnpublishFolder(key)));
        return;
      }
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      const s = this.getShare(file);
      if (!s) {
        menu.addItem(i => i.setTitle('نشر كرابط مباشر').setIcon('radio').onClick(() => this.publish(file)));
        return;
      }
      menu.addItem(i => i.setTitle('نسخ الرابط المباشر').setIcon('link').onClick(() => this.copyLink(file)));
      menu.addItem(i => i.setTitle(s.paused ? 'استئناف التحديث المباشر' : 'إيقاف التحديث مؤقتاً')
        .setIcon(s.paused ? 'play' : 'pause').onClick(() => this.setPaused(file, !s.paused)));
      menu.addItem(i => i.setTitle('إلغاء النشر').setIcon('trash').onClick(() => this.confirmUnpublish(file)));
    }));

    this.registerEvent(this.app.vault.on('modify', (file) => {
      if (!(file instanceof TFile)) return;
      const s = this.getShare(file);
      if (s && !s.paused) this.schedule(file);
      if (file.extension === 'md') { this.touchFolders(file.path); this.touchDependents(file.path); }
    }));

    // Typing in the editor (fires even before Obsidian writes the file to disk)
    this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
      const file = info && info.file;
      if (!(file instanceof TFile)) return;
      const s = this.getShare(file);
      if (s && !s.paused) this.schedule(file);
      if (file.extension === 'md') this.touchDependents(file.path);
      if (file.extension === 'md' && this.foldersFor(file.path).length) {
        this.dirty.add(file.path);
        this.touchFolders(file.path);
      }
    }));

    this.registerEvent(this.app.vault.on('create', (file) => {
      if (file instanceof TFile && file.extension === 'md') this.touchFolders(file.path);
    }));

    // Phones pause the app when you switch away: send pending changes right away,
    // and catch up on anything missed when the app comes back.
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.hidden) this.flushAll(); else this.reconcile();
    });
    this.registerEvent(this.app.workspace.on('quit', () => this.flushAll()));
    // Safety net: every 20 s compare shared notes with what was last sent.
    this.registerInterval(window.setInterval(() => this.reconcile(), 20000));

    this.registerEvent(this.app.vault.on('rename', async (file, oldPath) => {
      await this.folderRename(file, oldPath);
      const s = this.settings.shares[oldPath];
      if (!s) return;
      delete this.settings.shares[oldPath];
      this.settings.shares[file.path] = s;
      const t = this.timers.get(oldPath);
      if (t) { clearTimeout(t); this.timers.delete(oldPath); }
      await this.saveSettings();
      if (file instanceof TFile && !s.paused) this.schedule(file); // title follows the new name
      this.refreshStatus();
    }));

    this.registerEvent(this.app.vault.on('delete', async (file) => {
      await this.folderDelete(file);
      const s = this.settings.shares[file.path];
      if (!s) return;
      const t = this.timers.get(file.path);
      if (t) { clearTimeout(t); this.timers.delete(file.path); }
      try { await this.api('DELETE', '/gists/' + s.id); } catch (e) { /* already gone or offline */ }
      delete this.settings.shares[file.path];
      await this.saveSettings();
      new Notice('انحذفت الملاحظة «' + file.name + '» فتم إلغاء رابطها.');
    }));

    this.registerEvent(this.app.workspace.on('file-open', () => this.refreshStatus()));
    this.app.workspace.onLayoutReady(() => { this.refreshStatus(); this.reconcile(); });
  }

  onunload() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.ftimers.values()) clearTimeout(t);
    this.ftimers.clear();
  }

  // ---------- helpers ----------
  async saveSettings() { await this.saveData(this.settings); }

  activeMd() {
    const f = this.app.workspace.getActiveFile();
    return f && f.extension === 'md' ? f : null;
  }

  getShare(file) { return file ? this.settings.shares[file.path] : undefined; }

  linkFor(share) {
    const base = (this.settings.viewerUrl || '').trim();
    return base + (base.includes('?') ? '&' : '?') + 'id=' + encodeURIComponent(share.id);
  }

  ready() {
    if (this.settings.token.trim() && this.settings.viewerUrl.trim()) return true;
    new Notice('Live Note Link: حط التوكن في الإعدادات أولاً.', 8000);
    try { this.app.setting.open(); this.app.setting.openTabById(this.manifest.id); } catch (e) { /* ignore */ }
    return false;
  }

  gistBody(file, content) {
    return {
      description: file.basename,
      files: { [GIST_FILE]: { content: content.trim().length ? content : '_(ملاحظة فارغة)_' } }
    };
  }

  async api(method, path, body) {
    const headers = {
      'Authorization': 'Bearer ' + this.settings.token.trim(),
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await requestUrl({
      url: 'https://api.github.com' + path,
      method, headers,
      body: body ? JSON.stringify(body) : undefined,
      throw: false
    });
    if (res.status >= 200 && res.status < 300) {
      if (res.status === 204) return null;
      try { return res.json; } catch (e) { return null; }
    }
    const err = new Error('GitHub ' + res.status);
    err.status = res.status;
    try { err.ghMessage = res.json && res.json.message; } catch (e) { /* ignore */ }
    throw err;
  }

  async handleError(e, file) {
    const st = e && e.status;
    if (st === 401) new Notice('Live Note Link: التوكن غير صحيح أو منتهي. حدّثه من الإعدادات.', 8000);
    else if (st === 403 || st === 429) new Notice('Live Note Link: GitHub رفض الطلب (صلاحية gist ناقصة أو تجاوزت الحد). جرّب بعد شوي.', 8000);
    else if (st === 404 && file && this.getShare(file)) {
      delete this.settings.shares[file.path];
      await this.saveSettings();
      new Notice('Live Note Link: رابط «' + file.basename + '» انحذف من GitHub، فتم إلغاء نشره.', 8000);
    } else if (st === 422) new Notice('Live Note Link: GitHub رفض المحتوى (ممكن الملف كبير جداً).', 8000);
    else if (st) new Notice('Live Note Link: خطأ من GitHub (' + st + ')' + (e.ghMessage ? ': ' + e.ghMessage : ''), 8000);
    else new Notice('Live Note Link: ما فيه اتصال. بيتحدث الرابط مع الحفظ الجاي.', 5000);
    console.error('[Live Note Link]', e);
  }

  refreshStatus() {
    if (!this.statusEl) return;
    const f = this.activeMd();
    const s = this.getShare(f);
    if (!s) {
      const fk = f ? this.foldersFor(f.path).filter(k => this.isIncluded(this.app.vault.getAbstractFileByPath(f.path)))[0] : null;
      if (fk === undefined || fk === null) { this.statusEl.setText(''); return; }
      const busy = this.fInFlight.has(fk) || this.ftimers.has(fk);
      this.statusEl.setText(this.settings.folderShares[fk].paused ? '⏸ رابط المجلد موقوف'
        : busy ? '⟳ يحدّث رابط المجلد…' : '● ضمن رابط «' + this.folderTitle(fk) + '»');
      return;
    }
    if (s.paused) this.statusEl.setText('⏸ الرابط موقوف');
    else if (this.inFlight.has(f.path) || this.timers.has(f.path)) this.statusEl.setText('⟳ يحدّث الرابط…');
    else this.statusEl.setText('● رابط مباشر');
  }

  async getContent(file) {
    // Prefer the live editor text (newest), fall back to the saved file.
    try {
      const views = this.app.workspace.getLeavesOfType('markdown').map(l => l.view);
      for (const v of views) {
        if (v instanceof MarkdownView && v.file && v.file.path === file.path && v.editor) return v.editor.getValue();
      }
    } catch (e) { /* ignore */ }
    return await this.app.vault.read(file);
  }

  // Text that the link shows: the note, with every ![[embedded note]] replaced
  // by that note's text (readers can't open the other notes).
  async publishedContent(file) {
    const deps = new Set();
    const raw = await this.getContent(file);
    const content = await this.expandEmbeds(raw, file.path, 0, new Set([file.path + '#']), deps);
    return { content, deps: Array.from(deps) };
  }

  async expandEmbeds(text, sourcePath, depth, seen, deps) {
    if (depth > 3 || text.indexOf('![[') === -1) return text;
    const re = /!\[\[([^\]]+)\]\]/g;
    const out = [];
    let last = 0, m;
    while ((m = re.exec(text))) {
      out.push(text.slice(last, m.index));
      last = re.lastIndex;
      const target = m[1].split('|')[0];
      const h = target.indexOf('#');
      const linkpath = (h >= 0 ? target.slice(0, h) : target).trim();
      const sub = h >= 0 ? target.slice(h + 1).trim() : '';
      let f = null;
      try {
        f = linkpath ? this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath)
                     : this.app.vault.getAbstractFileByPath(sourcePath);
      } catch (e) { /* ignore */ }
      const key = f ? f.path + '#' + sub : '';
      if (!(f instanceof TFile) || f.extension !== 'md' || seen.has(key)) { out.push(m[0]); continue; }
      deps.add(f.path);
      let body = sub ? this.section(f, await this.app.vault.cachedRead(f), sub) : await this.getContent(f);
      if (body === null) { out.push(m[0]); continue; }
      body = body.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
      const seen2 = new Set(seen); seen2.add(key);
      body = (await this.expandEmbeds(body, f.path, depth + 1, seen2, deps)).trim();
      out.push('\n\n' + (sub ? '' : '### ' + f.basename + '\n\n') + body + '\n\n');
    }
    out.push(text.slice(last));
    return out.join('');
  }

  // part of a note: "#heading" or "#^block-id"
  section(file, text, sub) {
    const cache = this.app.metadataCache.getFileCache(file) || {};
    if (sub.startsWith('^')) {
      const b = cache.blocks && cache.blocks[sub.slice(1)];
      if (!b) return null;
      return text.slice(b.position.start.offset, b.position.end.offset).replace(/\s\^[\w-]+\s*$/, '');
    }
    const norm = s => String(s).trim().toLowerCase();
    const hs = cache.headings || [];
    const i = hs.findIndex(x => norm(x.heading) === norm(sub));
    if (i < 0) return null;
    let end = text.length;
    for (let j = i + 1; j < hs.length; j++) if (hs[j].level <= hs[i].level) { end = hs[j].position.start.offset; break; }
    return text.slice(hs[i].position.start.offset, end);
  }

  // a note that another shared note embeds changed: update that link too
  touchDependents(path) {
    for (const p of Object.keys(this.settings.shares)) {
      const s = this.settings.shares[p];
      if (!s || s.paused || !Array.isArray(s.deps) || !s.deps.includes(path)) continue;
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) this.schedule(f);
    }
  }

  flushAll() {
    for (const [path, t] of Array.from(this.timers.entries())) {
      clearTimeout(t);
      this.timers.delete(path);
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) this.sync(f);
    }
    for (const [key, t] of Array.from(this.ftimers.entries())) {
      clearTimeout(t);
      this.ftimers.delete(key);
      this.fsync(key);
    }
  }

  async reconcile() {
    if (!this.settings.token.trim()) return;
    for (const key of Object.keys(this.settings.folderShares)) {
      const fs = this.settings.folderShares[key];
      if (fs && !fs.paused && !this.fInFlight.has(key) && !this.ftimers.has(key)) this.fsync(key);
    }
    for (const path of Object.keys(this.settings.shares)) {
      const s = this.settings.shares[path];
      if (!s || s.paused || this.inFlight.has(path) || this.timers.has(path)) continue;
      const f = this.app.vault.getAbstractFileByPath(path);
      if (!(f instanceof TFile)) continue;
      try {
        const { content } = await this.publishedContent(f);
        if (hashText(content) !== s.hash || s.title !== f.basename) this.sync(f);
      } catch (e) { /* ignore */ }
    }
  }

  // ---------- actions ----------
  async publish(file) {
    if (!this.ready()) return;
    if (this.getShare(file)) { await this.copyLink(file); return; }
    const n = new Notice('جاري النشر…', 0);
    try {
      const { content, deps } = await this.publishedContent(file);
      const body = this.gistBody(file, content);
      body.public = false; // secret gist: only people with the link can find it
      const g = await this.api('POST', '/gists', body);
      this.settings.shares[file.path] = { id: g.id, paused: false, hash: hashText(content), title: file.basename, updated: Date.now(), deps };
      await this.saveSettings();
      n.hide();
      await this.copyLink(file, 'تم النشر ✓ والرابط انتسخ');
    } catch (e) {
      n.hide();
      await this.handleError(e, file);
    }
    this.refreshStatus();
  }

  async copyLink(file, msg) {
    const s = this.getShare(file);
    if (!s) return;
    const link = this.linkFor(s);
    try {
      await navigator.clipboard.writeText(link);
      new Notice(msg || 'الرابط انتسخ ✓');
    } catch (e) {
      new Notice('الرابط: ' + link, 15000);
    }
  }

  schedule(file) {
    const path = file.path;
    const old = this.timers.get(path);
    if (old) clearTimeout(old);
    const delay = Math.max(1, Number(this.settings.delaySeconds) || 2) * 1000;
    this.timers.set(path, setTimeout(() => {
      this.timers.delete(path);
      this.sync(file);
    }, delay));
    this.refreshStatus();
  }

  async sync(file, manual) {
    const path = file.path;
    const s = this.settings.shares[path];
    if (!s) return;
    if (!this.settings.token.trim()) return;
    if (this.inFlight.has(path)) { this.pending.add(path); return; }
    this.inFlight.add(path);
    this.refreshStatus();
    try {
      const { content, deps } = await this.publishedContent(file);
      s.deps = deps;
      const h = hashText(content);
      if (manual || h !== s.hash || s.title !== file.basename) {
        await this.api('PATCH', '/gists/' + s.id, this.gistBody(file, content));
        s.hash = h;
        s.title = file.basename;
        s.updated = Date.now();
        await this.saveSettings();
      }
      if (manual) new Notice('تم تحديث الرابط ✓');
    } catch (e) {
      await this.handleError(e, file);
    } finally {
      this.inFlight.delete(path);
      if (this.pending.delete(path)) {
        const f2 = this.app.vault.getAbstractFileByPath(path);
        if (f2 instanceof TFile) this.sync(f2);
      }
      this.refreshStatus();
    }
  }

  async setPaused(file, paused) {
    const s = this.getShare(file);
    if (!s) return;
    s.paused = paused;
    await this.saveSettings();
    if (paused) {
      const t = this.timers.get(file.path);
      if (t) { clearTimeout(t); this.timers.delete(file.path); }
      new Notice('⏸ التحديث موقوف. الناس يشوفون آخر نسخة نُشرت.');
    } else {
      new Notice('▶ رجع التحديث المباشر');
      await this.sync(file);
    }
    this.refreshStatus();
  }

  confirmUnpublish(file) {
    new ConfirmModal(this.app,
      'متأكد تبي تلغي نشر «' + file.basename + '»؟ الرابط بيتوقف عن العمل نهائياً (الملاحظة نفسها ما تنحذف).',
      'إلغاء النشر', () => this.unpublish(file)).open();
  }

  async unpublish(file) {
    const s = this.getShare(file);
    if (!s) return;
    try {
      await this.api('DELETE', '/gists/' + s.id);
    } catch (e) {
      if (e && e.status !== 404) { await this.handleError(e, null); return; }
    }
    delete this.settings.shares[file.path];
    await this.saveSettings();
    new Notice('تم إلغاء النشر ✓');
    this.refreshStatus();
  }

  // ================= folder / whole-vault links =================
  // One secret gist per shared folder: every note is a file (n1.md, n2.md, …)
  // plus _index.json that lists their real paths. Keys never change, so links
  // to a single note inside the folder keep working after renames.

  folderTitle(key) {
    if (key === '/') return this.app.vault.getName();
    return key.split('/').pop();
  }

  inFolder(path, key) { return key === '/' || path === key || path.startsWith(key + '/'); }

  foldersFor(path) {
    return Object.keys(this.settings.folderShares).filter(k => this.inFolder(path, k));
  }

  excludedList() {
    return String(this.settings.excludeFolders || '').split(/\r?\n|,|،/)
      .map(x => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
  }

  isIncluded(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return false;
    const parts = file.path.split('/').slice(0, -1);
    for (const ex of this.excludedList()) {
      if (file.path === ex || file.path.startsWith(ex + '/')) return false;
      if (!ex.includes('/') && parts.includes(ex)) return false; // a bare name matches that folder anywhere
    }
    try {
      const fm = this.app.metadataCache.getFileCache(file);
      const v = fm && fm.frontmatter && fm.frontmatter.publish;
      if (v === false || v === 'false' || v === 'no' || v === 'لا') return false;
    } catch (e) { /* ignore */ }
    return true;
  }

  folderFiles(key) {
    const all = this.app.vault.getMarkdownFiles()
      .filter(f => this.inFolder(f.path, key) && this.isIncluded(f))
      .sort((a, b) => a.path.localeCompare(b.path, 'ar'));
    return { list: all.slice(0, MAX_FOLDER_NOTES), total: all.length };
  }

  folderLink(fs) {
    const base = (this.settings.viewerUrl || '').trim();
    return base + (base.includes('?') ? '&' : '?') + 'id=' + encodeURIComponent(fs.id);
  }

  touchFolders(path) {
    for (const key of this.foldersFor(path)) {
      const fs = this.settings.folderShares[key];
      if (fs && !fs.paused) this.fschedule(key);
    }
  }

  fschedule(key) {
    const old = this.ftimers.get(key);
    if (old) clearTimeout(old);
    const delay = Math.max(1, Number(this.settings.delaySeconds) || 2) * 1000;
    this.ftimers.set(key, setTimeout(() => { this.ftimers.delete(key); this.fsync(key); }, delay));
    this.refreshStatus();
  }

  confirmPublishFolder(key) {
    if (!this.ready()) return;
    if (this.settings.folderShares[key]) { this.copyFolderLink(key); return; }
    const { list, total } = this.folderFiles(key);
    if (!total) { new Notice('ما فيه ملاحظات في هذا المجلد.'); return; }
    let text = (key === '/' ? 'بتنشر الخزنة كاملة' : 'بتنشر المجلد «' + this.folderTitle(key) + '»') +
      ' (' + total + ' ملاحظة) برابط واحد. أي أحد عنده الرابط يقدر يقرأ كل هذي الملاحظات.';
    if (total > MAX_FOLDER_NOTES) text += ' الرابط يتسع لـ ' + MAX_FOLDER_NOTES + ' ملاحظة بس، فبيتنشر أول ' + list.length + ' منها.';
    const ex = this.excludedList();
    text += ex.length ? ' المجلدات المستثناة: ' + ex.join('، ') + '.' : ' تقدر تستثني مجلدات خاصة من إعدادات الإضافة.';
    new ConfirmModal(this.app, text, 'نشر', () => this.publishFolder(key)).open();
  }

  buildIndex(key, list, recs) {
    const cut = key === '/' ? 0 : key.length + 1;
    return JSON.stringify({
      v: 1,
      title: this.folderTitle(key),
      notes: list.map(f => ({ k: recs[f.path].key, p: f.path.slice(cut) }))
    });
  }

  async publishFolder(key) {
    if (!this.ready()) return;
    const n = new Notice('جاري نشر المجلد…', 0);
    try {
      const { list, total } = this.folderFiles(key);
      const fs = { id: null, paused: false, files: {}, next: 1, indexHash: '', updated: 0 };
      const files = {};
      for (const f of list) {
        const content = await this.getContent(f);
        const rec = { key: 'n' + (fs.next++) + '.md', hash: hashText(content), mtime: f.stat.mtime };
        fs.files[f.path] = rec;
        files[rec.key] = { content: content.trim().length ? content : EMPTY_NOTE };
      }
      const index = this.buildIndex(key, list, fs.files);
      files[INDEX_FILE] = { content: index };
      fs.indexHash = hashText(index);
      const g = await this.api('POST', '/gists', { description: this.folderTitle(key), public: false, files });
      fs.id = g.id;
      fs.updated = Date.now();
      this.settings.folderShares[key] = fs;
      for (const f of list) this.dirty.delete(f.path);
      await this.saveSettings();
      n.hide();
      await this.copyFolderLink(key, 'تم نشر ' + list.length + ' ملاحظة ✓ والرابط انتسخ');
      if (total > list.length) new Notice('تنبيه: انتشر أول ' + list.length + ' من ' + total + ' ملاحظة بس.', 10000);
    } catch (e) {
      n.hide();
      await this.handleError(e, null);
    }
    this.refreshStatus();
  }

  async copyFolderLink(key, msg) {
    const fs = this.settings.folderShares[key];
    if (!fs) return;
    const link = this.folderLink(fs);
    try { await navigator.clipboard.writeText(link); new Notice(msg || 'رابط المجلد انتسخ ✓'); }
    catch (e) { new Notice('الرابط: ' + link, 15000); }
  }

  async fsync(key, manual) {
    const fs = this.settings.folderShares[key];
    if (!fs || !this.settings.token.trim()) return;
    if (fs.paused && !manual) return;
    if (this.fInFlight.has(key)) { this.fPending.add(key); return; }
    this.fInFlight.add(key);
    this.refreshStatus();
    const sentDirty = [];
    try {
      const { list } = this.folderFiles(key);
      const files = {};
      const newRecs = {};
      const hashes = {};
      let next = fs.next;
      for (const f of list) {
        const old = fs.files[f.path];
        const rec = old ? Object.assign({}, old) : { key: 'n' + (next++) + '.md', hash: '', mtime: 0 };
        newRecs[f.path] = rec;
        const isDirty = this.dirty.has(f.path);
        if (!manual && old && old.hash && old.mtime === f.stat.mtime && !isDirty) continue;
        if (isDirty) sentDirty.push(f.path);
        const content = await this.getContent(f);
        const h = hashText(content);
        rec.mtime = f.stat.mtime;
        if (manual || h !== rec.hash) {
          files[rec.key] = { content: content.trim().length ? content : EMPTY_NOTE };
          hashes[f.path] = h;
        }
      }
      for (const path of Object.keys(fs.files)) {
        if (!newRecs[path]) files[fs.files[path].key] = null; // removed, moved out or excluded
      }
      const index = this.buildIndex(key, list, newRecs);
      const ih = hashText(index);
      if (ih !== fs.indexHash || manual) files[INDEX_FILE] = { content: index };
      if (Object.keys(files).length) {
        const body = { files };
        if (manual || fs.title !== this.folderTitle(key)) body.description = this.folderTitle(key);
        await this.api('PATCH', '/gists/' + fs.id, body);
        fs.updated = Date.now();
        fs.title = this.folderTitle(key);
      }
      for (const p of Object.keys(hashes)) newRecs[p].hash = hashes[p];
      fs.files = newRecs;
      fs.next = next;
      fs.indexHash = ih;
      await this.saveSettings();
      for (const p of sentDirty) this.dirty.delete(p);
      if (manual) new Notice('تم تحديث رابط المجلد ✓');
    } catch (e) {
      if (e && e.status === 404) {
        delete this.settings.folderShares[key];
        await this.saveSettings();
        new Notice('Live Note Link: رابط «' + this.folderTitle(key) + '» انحذف من GitHub، فتم إلغاء نشره.', 8000);
      } else await this.handleError(e, null);
    } finally {
      this.fInFlight.delete(key);
      if (this.fPending.delete(key)) this.fsync(key);
      this.refreshStatus();
    }
  }

  async setFolderPaused(key, paused) {
    const fs = this.settings.folderShares[key];
    if (!fs) return;
    fs.paused = paused;
    await this.saveSettings();
    if (paused) {
      const t = this.ftimers.get(key);
      if (t) { clearTimeout(t); this.ftimers.delete(key); }
      new Notice('⏸ تحديث رابط المجلد موقوف.');
    } else {
      new Notice('▶ رجع التحديث المباشر للمجلد');
      await this.fsync(key);
    }
    this.refreshStatus();
  }

  confirmUnpublishFolder(key) {
    new ConfirmModal(this.app,
      'متأكد تبي تلغي نشر «' + this.folderTitle(key) + '»؟ الرابط بيتوقف نهائياً (الملاحظات نفسها ما تنحذف).',
      'إلغاء النشر', () => this.unpublishFolder(key)).open();
  }

  async unpublishFolder(key) {
    const fs = this.settings.folderShares[key];
    if (!fs) return;
    try { await this.api('DELETE', '/gists/' + fs.id); }
    catch (e) { if (e && e.status !== 404) { await this.handleError(e, null); return; } }
    const t = this.ftimers.get(key);
    if (t) { clearTimeout(t); this.ftimers.delete(key); }
    delete this.settings.folderShares[key];
    await this.saveSettings();
    new Notice('تم إلغاء نشر المجلد ✓');
    this.refreshStatus();
  }

  async folderRename(file, oldPath) {
    let changed = false;
    // the shared folder itself was renamed or moved
    if (file instanceof TFolder && this.settings.folderShares[oldPath] && oldPath !== '/') {
      this.settings.folderShares[file.path] = this.settings.folderShares[oldPath];
      delete this.settings.folderShares[oldPath];
      const t = this.ftimers.get(oldPath);
      if (t) { clearTimeout(t); this.ftimers.delete(oldPath); }
      changed = true;
    }
    // keep each note's key (so its link survives) when a note or a parent folder moves
    for (const key of Object.keys(this.settings.folderShares)) {
      const recs = this.settings.folderShares[key].files;
      for (const p of Object.keys(recs)) {
        let np = null;
        if (p === oldPath) np = file.path;
        else if (p.startsWith(oldPath + '/')) np = file.path + p.slice(oldPath.length);
        if (np && !recs[np]) { recs[np] = recs[p]; recs[np].mtime = 0; delete recs[p]; changed = true; }
      }
    }
    if (this.dirty.delete(oldPath)) this.dirty.add(file.path);
    if (changed) await this.saveSettings();
    for (const key of Object.keys(this.settings.folderShares)) {
      if (this.inFolder(file.path, key) || this.inFolder(oldPath, key)) {
        if (!this.settings.folderShares[key].paused) this.fschedule(key);
      }
    }
  }

  async folderDelete(file) {
    if (file instanceof TFolder && this.settings.folderShares[file.path]) {
      const fs = this.settings.folderShares[file.path];
      try { await this.api('DELETE', '/gists/' + fs.id); } catch (e) { /* already gone or offline */ }
      delete this.settings.folderShares[file.path];
      await this.saveSettings();
      new Notice('انحذف المجلد «' + file.name + '» فتم إلغاء رابطه.');
      return;
    }
    this.dirty.delete(file.path);
    this.touchFolders(file.path);
  }
};

class LNLSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Live Note Link' });

    new Setting(containerEl)
      .setName('GitHub token')
      .setDesc('توكن classic بصلاحية gist فقط. ينحفظ داخل مجلد .obsidian، فلا تشارك هذا المجلد مع أحد.')
      .addText(t => {
        t.inputEl.type = 'password';
        t.setPlaceholder('ghp_...').setValue(p.settings.token)
          .onChange(async v => { p.settings.token = v.trim(); await p.saveSettings(); });
      })
      .addButton(b => b.setButtonText('اختبار').onClick(async () => {
        try {
          await p.api('GET', '/gists?per_page=1');
          new Notice('التوكن شغّال ✓');
        } catch (e) { await p.handleError(e, null); }
      }));

    new Setting(containerEl)
      .setName('رابط صفحة العرض')
      .setDesc('رابط GitHub Pages اللي عليه index.html. مضبوط مسبقاً، لا تغيّره.')
      .addText(t => t.setPlaceholder('https://USERNAME.github.io/notes-viewer/')
        .setValue(p.settings.viewerUrl)
        .onChange(async v => { p.settings.viewerUrl = v.trim(); await p.saveSettings(); }));

    new Setting(containerEl)
      .setName('مدة الانتظار بعد الحفظ (ثواني)')
      .setDesc('ينتظر هالمدة بعد آخر تعديل قبل ما يحدّث الرابط.')
      .addSlider(s => s.setLimits(1, 30, 1).setValue(Number(p.settings.delaySeconds) || 2)
        .setDynamicTooltip()
        .onChange(async v => { p.settings.delaySeconds = v; await p.saveSettings(); }));

    containerEl.createEl('h3', { text: 'نشر مجلد أو الخزنة كاملة' });
    containerEl.createEl('p', { cls: 'setting-item-description',
      text: 'لنشر مجلد: اضغط ضغطة طويلة (أو كليك يمين) على المجلد واختر «نشر المجلد كرابط مباشر». الرابط فيه قائمة بكل الملاحظات وبحث فيها كلها.' });

    new Setting(containerEl)
      .setName('مجلدات مستثناة')
      .setDesc('ما تنشر أبداً ضمن روابط المجلدات. اكتب كل مجلد في سطر، مثل: خاص. وأي ملاحظة فيها publish: false في الخصائص ما تنشر بعد.')
      .addTextArea(t => {
        t.setPlaceholder('خاص\nيوميات').setValue(p.settings.excludeFolders || '')
          .onChange(async v => {
            p.settings.excludeFolders = v;
            await p.saveSettings();
            for (const k of Object.keys(p.settings.folderShares)) if (!p.settings.folderShares[k].paused) p.fschedule(k);
          });
        t.inputEl.rows = 3;
        t.inputEl.setAttr('dir', 'auto');
      });

    const fkeys = Object.keys(p.settings.folderShares);
    if (!p.settings.folderShares['/']) {
      new Setting(containerEl)
        .setName('الخزنة كاملة')
        .setDesc('رابط واحد فيه كل ملاحظات الخزنة (ما عدا المستثناة).')
        .addButton(b => b.setButtonText('نشر الخزنة').setCta().onClick(() => p.confirmPublishFolder('/')));
    }
    for (const key of fkeys) {
      const fs = p.settings.folderShares[key];
      const count = Object.keys(fs.files || {}).length;
      const row = new Setting(containerEl)
        .setName(key === '/' ? '📚 الخزنة كاملة' : '📁 ' + key)
        .setDesc((fs.paused ? '⏸ موقوف' : '● مباشر') + ' · ' + count + ' ملاحظة');
      row.settingEl.addClass('lnl-share-row');
      row.addButton(b => b.setButtonText('نسخ الرابط').onClick(() => p.copyFolderLink(key)));
      row.addButton(b => b.setButtonText('إلغاء النشر').setWarning().onClick(() => {
        new ConfirmModal(p.app, 'إلغاء نشر «' + p.folderTitle(key) + '»؟ الرابط بيتوقف نهائياً.', 'إلغاء النشر', async () => {
          await p.unpublishFolder(key);
          this.display();
        }).open();
      }));
    }

    containerEl.createEl('h3', { text: 'الملاحظات المنشورة' });
    const paths = Object.keys(p.settings.shares);
    if (!paths.length) {
      containerEl.createEl('p', { text: 'ما فيه ملاحظات منشورة حالياً.' });
      return;
    }
    for (const path of paths) {
      const s = p.settings.shares[path];
      const row = new Setting(containerEl)
        .setName(path)
        .setDesc(s.paused ? '⏸ موقوف' : '● مباشر');
      row.settingEl.addClass('lnl-share-row');
      row.addButton(b => b.setButtonText('نسخ الرابط').onClick(async () => {
        try { await navigator.clipboard.writeText(p.linkFor(s)); new Notice('الرابط انتسخ ✓'); }
        catch (e) { new Notice(p.linkFor(s), 15000); }
      }));
      row.addButton(b => b.setButtonText('إلغاء النشر').setWarning().onClick(() => {
        const f = p.app.vault.getAbstractFileByPath(path);
        new ConfirmModal(p.app, 'إلغاء نشر «' + path + '»؟ الرابط بيتوقف نهائياً.', 'إلغاء النشر', async () => {
          if (f instanceof TFile) await p.unpublish(f);
          else {
            try { await p.api('DELETE', '/gists/' + s.id); } catch (e) { /* ignore */ }
            delete p.settings.shares[path];
            await p.saveSettings();
          }
          this.display();
        }).open();
      }));
    }
  }
}
