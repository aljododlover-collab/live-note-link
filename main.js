'use strict';
/*
 * Live Note Link — share Obsidian notes as live, read-only links.
 * Each shared note is stored in a secret GitHub Gist that is updated
 * a few seconds after every save. Readers open it through a small viewer
 * page (index.html) hosted on GitHub Pages. No build step needed.
 */
const { Plugin, PluginSettingTab, Setting, Notice, Modal, requestUrl, TFile, MarkdownView } = require('obsidian');

const DEFAULT_SETTINGS = { token: '', viewerUrl: 'https://aljododlover-collab.github.io/notes-viewer/', delaySeconds: 2, shares: {} };
const GIST_FILE = 'note.md';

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
    this.timers = new Map();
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

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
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
    }));

    // Typing in the editor (fires even before Obsidian writes the file to disk)
    this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
      const file = info && info.file;
      if (!(file instanceof TFile)) return;
      const s = this.getShare(file);
      if (s && !s.paused) this.schedule(file);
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
    if (!s) { this.statusEl.setText(''); return; }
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

  flushAll() {
    for (const [path, t] of Array.from(this.timers.entries())) {
      clearTimeout(t);
      this.timers.delete(path);
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) this.sync(f);
    }
  }

  async reconcile() {
    if (!this.settings.token.trim()) return;
    for (const path of Object.keys(this.settings.shares)) {
      const s = this.settings.shares[path];
      if (!s || s.paused || this.inFlight.has(path) || this.timers.has(path)) continue;
      const f = this.app.vault.getAbstractFileByPath(path);
      if (!(f instanceof TFile)) continue;
      try {
        const content = await this.getContent(f);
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
      const content = await this.getContent(file);
      const body = this.gistBody(file, content);
      body.public = false; // secret gist: only people with the link can find it
      const g = await this.api('POST', '/gists', body);
      this.settings.shares[file.path] = { id: g.id, paused: false, hash: hashText(content), title: file.basename, updated: Date.now() };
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
      const content = await this.getContent(file);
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
