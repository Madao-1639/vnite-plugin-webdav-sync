'use strict'

const fs = require('fs')
const path = require('path')

const SETTINGS_ENTRY_ID = 'webdav-sync-settings-log-entry'
const SETTINGS_STYLE_ID = 'webdav-sync-settings-log-style'
const OVERLAY_HOST_ID = 'webdav-sync-log-overlay-host'

function buildCollectHostThemeExpr() {
  return `(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.querySelector('#root') || document.querySelector('#app') || body;
    const rootStyle = getComputedStyle(root);
    const bodyStyle = getComputedStyle(body);
    const htmlStyle = getComputedStyle(html);

    let isDark = true;
    if (html.classList.contains('dark')) {
      isDark = true;
    } else if (html.classList.contains('light')) {
      isDark = false;
    } else {
      const m = (bodyStyle.color || '').match(/(\\d+)\\D+(\\d+)\\D+(\\d+)/);
      if (m) isDark = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3 > 140;
    }

    const resolveVarColor = (varName, fallback) => {
      try {
        const raw = htmlStyle.getPropertyValue(varName).trim() || bodyStyle.getPropertyValue(varName).trim();
        if (!raw) return fallback;
        const probe = document.createElement('span');
        probe.style.position = 'fixed';
        probe.style.visibility = 'hidden';
        probe.style.pointerEvents = 'none';
        probe.style.color = (raw.includes('(') || raw.startsWith('#')) ? raw : ('hsl(' + raw + ')');
        body.appendChild(probe);
        const computed = getComputedStyle(probe).color;
        probe.remove();
        return computed || fallback;
      } catch {
        return fallback;
      }
    };

    const defaultBg = isDark ? 'rgb(20, 22, 28)' : 'rgb(248, 250, 252)';
    const defaultFg = isDark ? 'rgb(235, 238, 245)' : 'rgb(24, 28, 36)';
    const defaultCard = isDark ? 'rgb(28, 31, 40)' : 'rgb(255, 255, 255)';
    const defaultMuted = isDark ? 'rgb(38, 42, 54)' : 'rgb(241, 245, 249)';
    const defaultMutedFg = isDark ? 'rgb(154, 163, 180)' : 'rgb(100, 116, 139)';
    const defaultBorder = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)';
    const defaultPrimary = isDark ? 'rgb(122, 146, 230)' : 'rgb(76, 98, 217)';
    const defaultPrimaryFg = 'rgb(255, 255, 255)';
    const defaultDanger = isDark ? 'rgb(247, 118, 142)' : 'rgb(220, 38, 38)';

    return {
      isDark,
      fontFamily: rootStyle.fontFamily || bodyStyle.fontFamily || '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
      fontSize: Math.max(13, Math.min(20, parseFloat(rootStyle.fontSize) || parseFloat(bodyStyle.fontSize) || 14)),
      colors: {
        background: resolveVarColor('--background', bodyStyle.backgroundColor && bodyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' ? bodyStyle.backgroundColor : defaultBg),
        foreground: resolveVarColor('--foreground', bodyStyle.color || defaultFg),
        card: resolveVarColor('--card', defaultCard),
        muted: resolveVarColor('--muted', defaultMuted),
        mutedForeground: resolveVarColor('--muted-foreground', defaultMutedFg),
        border: resolveVarColor('--border', defaultBorder),
        primary: resolveVarColor('--primary', defaultPrimary),
        primaryForeground: resolveVarColor('--primary-foreground', defaultPrimaryFg),
        destructive: resolveVarColor('--destructive', defaultDanger)
      }
    };
  })()`
}

function buildMountSettingsLogButtonScript(options) {
  const { ipcOpenChannel } = options
  return `(() => {
    const ENTRY_ID = ${JSON.stringify(SETTINGS_ENTRY_ID)};
    const STYLE_ID = ${JSON.stringify(SETTINGS_STYLE_ID)};
    const OVERLAY_ID = ${JSON.stringify(OVERLAY_HOST_ID)};
    const IPC_OPEN = ${JSON.stringify(ipcOpenChannel)};
    const CONFIG_TITLES = [
      '启用 WebDAV 同步',
      'WebDAV 服务器地址',
      '立即手动同步一次'
    ];

    if (window.__webdavSyncSettingsInstalled) {
      if (typeof window.__webdavSyncSettingsSync === 'function') window.__webdavSyncSettingsSync();
      return 'updated';
    }
    window.__webdavSyncSettingsInstalled = true;

    const invokeOpen = () => {
      try {
        if (window.electron && window.electron.ipcRenderer && typeof window.electron.ipcRenderer.invoke === 'function') {
          window.electron.ipcRenderer.invoke(IPC_OPEN).catch(() => {});
        }
      } catch {}
    };

    const ensureStyle = () => {
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = \`
        #\${ENTRY_ID}.vn-log-settings-fallback {
          box-sizing: border-box;
          width: 100%;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 16px;
          padding: 16px 20px;
          border-radius: 12px;
          border: 1px solid rgba(128, 128, 128, 0.22);
          background: rgba(128, 128, 128, 0.06);
          font: inherit;
        }
        #\${ENTRY_ID} .vn-log-settings-btn-fallback {
          cursor: pointer;
          font: inherit;
          font-size: 13px;
          white-space: nowrap;
          padding: 6px 14px;
          border-radius: 8px;
          border: 1px solid rgba(128, 128, 128, 0.35);
          background: transparent;
          color: inherit;
        }
      \`;
      (document.head || document.documentElement).appendChild(style);
    };

    const hitsTitle = (text) => {
      let c = 0;
      for (const t of CONFIG_TITLES) {
        if (text.includes(t)) c += 1;
      }
      return c;
    };

    const isStaticFlowButton = (btn) => {
      try {
        const cs = getComputedStyle(btn);
        if (cs.position === 'absolute' || cs.position === 'fixed') return false;
        const rect = btn.getBoundingClientRect();
        return rect.width >= 36 && rect.height >= 24 && rect.height <= 48;
      } catch {
        return false;
      }
    };

    const findDialogButtonSample = (dialog) => {
      const btns = Array.from(dialog.querySelectorAll('button')).filter((btn) => {
        if (btn.closest('#' + ENTRY_ID)) return false;
        if (!isStaticFlowButton(btn)) return false;
        return /^(取消|Cancel)$/i.test((btn.textContent || '').trim());
      });
      if (btns.length) return btns[0];
      const fallback = Array.from(dialog.querySelectorAll('button')).filter((btn) => {
        if (btn.closest('#' + ENTRY_ID)) return false;
        if (!isStaticFlowButton(btn)) return false;
        const txt = (btn.textContent || '').trim();
        return txt.length > 0 && !/^(保存|应用|Save|Apply|关闭|Close)$/i.test(txt);
      });
      return fallback[0] || null;
    };

    const findSettingsRows = () => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      for (const dialog of dialogs) {
        const fullText = dialog.textContent || '';
        if (!fullText.includes('WebDAV 同步') || hitsTitle(fullText) < 2) continue;

        const leaves = Array.from(dialog.querySelectorAll('*')).filter((node) => {
          if (node.children.length > 0) return false;
          if (node.closest('#' + ENTRY_ID)) return false;
          return CONFIG_TITLES.includes((node.textContent || '').trim());
        });
        for (const leaf of leaves) {
          let rowCandidate = leaf.parentElement;
          while (rowCandidate && rowCandidate !== dialog) {
            const parent = rowCandidate.parentElement;
            if (!parent || parent === dialog) break;
            const siblings = Array.from(parent.children).filter((ch) => ch.id !== ENTRY_ID);
            const matchedRows = siblings.filter((ch) => hitsTitle(ch.textContent || '') === 1);
            if (matchedRows.length >= 2) {
              const sampleRow = matchedRows[matchedRows.length - 1] || rowCandidate;
              return { dialog, rows: parent, sampleRow };
            }
            rowCandidate = parent;
          }
        }
      }
      return null;
    };

    const syncSettings = () => {
      const match = findSettingsRows();
      if (!match) return;
      const { dialog, rows, sampleRow } = match;
      const existing = document.getElementById(ENTRY_ID);
      if (existing && existing.parentElement === rows) return;
      if (existing) existing.remove();

      ensureStyle();

      const btnSample = findDialogButtonSample(dialog);
      const createBtn = () => {
        const btn = btnSample ? btnSample.cloneNode(false) : document.createElement('button');
        if (!btnSample) {
          btn.className = 'vn-log-settings-btn-fallback';
        } else {
          btn.removeAttribute('id');
          btn.style.position = 'static';
        }
        btn.type = 'button';
        btn.textContent = '打开日志';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          invokeOpen();
        });
        return btn;
      };

      if (sampleRow) {
        const bar = sampleRow.cloneNode(true);
        bar.id = ENTRY_ID;

        const leaves = Array.from(bar.querySelectorAll('*')).filter((el) => el.children.length === 0);
        const titleNode = leaves.find((el) => CONFIG_TITLES.includes((el.textContent || '').trim()));
        if (titleNode) {
          titleNode.textContent = '查看同步日志';
          if (titleNode.tagName === 'LABEL') titleNode.removeAttribute('for');
          const box = titleNode.parentElement;
          if (box) {
            const descNode = Array.from(box.children).find((ch) => ch !== titleNode && (ch.textContent || '').trim().length > 0);
            if (descNode) {
              descNode.textContent = '打开原生日志弹层（支持实时查看、按级别筛选、搜索、复制与定位 .log 文件）';
            }
          }
        }

        const control = bar.querySelector('button, [role="switch"], input, select');
        const actionBtn = createBtn();
        if (control && control.parentElement) {
          control.parentElement.replaceChild(actionBtn, control);
        } else {
          bar.appendChild(actionBtn);
        }

        rows.appendChild(bar);
        return;
      }

      const bar = document.createElement('div');
      bar.id = ENTRY_ID;
      bar.className = 'vn-log-settings-fallback';
      const left = document.createElement('div');
      const t = document.createElement('div');
      t.textContent = '查看同步日志';
      const d = document.createElement('div');
      d.textContent = '打开原生日志弹层（支持实时查看、按级别筛选、搜索、复制与定位 .log 文件）';
      left.appendChild(t);
      left.appendChild(d);
      bar.appendChild(left);
      bar.appendChild(createBtn());
      rows.appendChild(bar);
    };

    let scheduled = false;
    const scheduleSync = () => {
      if (scheduled) return;
      scheduled = true;
      window.setTimeout(() => {
        scheduled = false;
        try { syncSettings(); } catch {}
      }, 16);
    };

    const isOurs = (node) => {
      let cur = node;
      while (cur && cur !== document.body) {
        if (cur.id === ENTRY_ID || cur.id === OVERLAY_ID) return true;
        cur = cur.parentNode;
      }
      return false;
    };

    const observer = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i++) {
        if (!isOurs(records[i].target)) {
          scheduleSync();
          return;
        }
      }
    });

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    const timer = window.setInterval(scheduleSync, 1500);

    window.__webdavSyncSettingsSync = syncSettings;
    window.__webdavSyncSettingsTeardown = () => {
      try { observer.disconnect(); } catch {}
      window.clearInterval(timer);
      const e = document.getElementById(ENTRY_ID);
      if (e) e.remove();
      const s = document.getElementById(STYLE_ID);
      if (s) s.remove();
      delete window.__webdavSyncSettingsInstalled;
      delete window.__webdavSyncSettingsSync;
      delete window.__webdavSyncSettingsTeardown;
    };

    syncSettings();
    return 'installed';
  })();`
}

function buildUnmountSettingsLogButtonScript() {
  return `(() => {
    if (typeof window.__webdavSyncSettingsTeardown === 'function') {
      window.__webdavSyncSettingsTeardown();
      return 'teardown';
    }
    for (const id of [${JSON.stringify(SETTINGS_ENTRY_ID)}, ${JSON.stringify(SETTINGS_STYLE_ID)}]) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    return 'unmounted';
  })();`
}

function parseLogViewerTemplate(htmlPath) {
  const raw = fs.readFileSync(htmlPath, 'utf8')
  const styleMatch = raw.match(/<style>([\s\S]*?)<\/style>/i)
  const bodyMatch = raw.match(/<body>([\s\S]*?)<script>/i)
  const scriptMatch = raw.match(/<script>([\s\S]*?)<\/script>/i)

  if (!styleMatch || !bodyMatch || !scriptMatch) {
    throw new Error('Failed to parse log-viewer.html sections')
  }

  let css = styleMatch[1]
    .replace(/:root\[data-theme="vnite"\]\[data-mode="dark"\]/g, '.vn-log-shell[data-theme="vnite"][data-mode="dark"]')
    .replace(/:root\[data-theme="vnite"\]\[data-mode="light"\]/g, '.vn-log-shell[data-theme="vnite"][data-mode="light"]')
    .replace(/:root\s*\{/g, '.vn-log-shell {')
    .replace(/(^|[\r\n}][ \t]*)html,\s*body\s*\{/g, '$1.vn-log-shell {')
    .replace(/(^|[\r\n}][ \t]*)html\s*\{/g, '$1.vn-log-shell {')
    .replace(/(^|[\r\n}][ \t]*)body\s*\{/g, '$1.vn-log-shell {')

  css += `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      display: none;
    }
    :host([data-open="true"]) {
      display: block;
    }
    .vn-log-backdrop {
      position: fixed;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 3vh 3vw;
      background: rgba(0, 0, 0, 0.48);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      animation: vnLogFadeIn 150ms ease-out;
    }
    .vn-log-backdrop[data-mode="light"] {
      background: rgba(15, 23, 42, 0.28);
    }
    @keyframes vnLogFadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    .vn-log-shell {
      position: relative;
      width: min(1080px, 92vw);
      height: min(720px, 88vh);
      border-radius: 16px;
      border: 1px solid var(--border);
      overflow: hidden;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.46);
      animation: vnLogPopIn 180ms cubic-bezier(.16, .9, .3, 1);
    }
    .vn-log-shell[data-theme="vnite"] {
      background: color-mix(in srgb, var(--bg) 88%, transparent);
      backdrop-filter: blur(22px) saturate(1.15);
      -webkit-backdrop-filter: blur(22px) saturate(1.15);
    }
    @keyframes vnLogPopIn {
      from { opacity: 0; transform: translateY(8px) scale(0.985); }
      to { opacity: 1; transform: none; }
    }
    .vn-log-shell .toast {
      position: absolute;
      right: 16px;
      bottom: 42px;
      z-index: 20;
    }
  `

  return {
    css,
    bodyHtml: bodyMatch[1],
    script: scriptMatch[1]
  }
}

function buildOpenLogOverlayScript(options) {
  const {
    htmlPath = path.join(__dirname, 'log-viewer.html'),
    ipcChannels
  } = options
  const tpl = parseLogViewerTemplate(htmlPath)
  const collectThemeExpr = buildCollectHostThemeExpr()

  return `(() => {
    const HOST_ID = ${JSON.stringify(OVERLAY_HOST_ID)};
    const IPC = ${JSON.stringify(ipcChannels)};

    const collectTheme = () => {
      try { return ${collectThemeExpr}; } catch { return null; }
    };

    const existing = window.__webdavLogOverlay;
    if (existing && document.getElementById(HOST_ID)) {
      existing.open();
      return 'reopened';
    }

    const old = document.getElementById(HOST_ID);
    if (old) old.remove();

    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = ${JSON.stringify(tpl.css)};
    shadow.appendChild(styleEl);

    const backdrop = document.createElement('div');
    backdrop.className = 'vn-log-backdrop';

    const shell = document.createElement('div');
    shell.className = 'vn-log-shell';
    shell.innerHTML = ${JSON.stringify(tpl.bodyHtml)};

    backdrop.appendChild(shell);
    shadow.appendChild(backdrop);
    (document.body || document.documentElement).appendChild(host);

    let isOpen = false;
    const logListeners = new Set();
    const syncStateListeners = new Set();
    const reopenListeners = new Set();
    const keydownHandlers = [];

    const applyHostTheme = () => {
      const theme = collectTheme();
      if (!theme || !theme.colors) return;
      const c = theme.colors;
      backdrop.setAttribute('data-mode', theme.isDark ? 'dark' : 'light');
      shell.setAttribute('data-theme', 'vnite');
      shell.setAttribute('data-mode', theme.isDark ? 'dark' : 'light');
      shell.style.setProperty('--bg', c.background);
      shell.style.setProperty('--panel', c.card);
      shell.style.setProperty('--panel-2', c.muted);
      shell.style.setProperty('--border', c.border);
      shell.style.setProperty('--text', c.foreground);
      shell.style.setProperty('--muted', c.mutedForeground);
      shell.style.setProperty('--primary', c.primary);
      shell.style.setProperty('--primary-fg', c.primaryForeground);
      shell.style.setProperty('--error', c.destructive);
      if (theme.fontFamily) shell.style.setProperty('--host-font', theme.fontFamily);
      if (theme.fontSize) shell.style.setProperty('--host-size', theme.fontSize + 'px');
    };

    const closeOverlay = () => {
      isOpen = false;
      host.removeAttribute('data-open');
    };

    const openOverlay = () => {
      isOpen = true;
      host.setAttribute('data-open', 'true');
      applyHostTheme();
      for (const fn of reopenListeners) {
        try { fn(); } catch {}
      }
    };

    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) closeOverlay();
    });

    const invokeIpc = (channel, ...args) => {
      if (window.electron && window.electron.ipcRenderer && typeof window.electron.ipcRenderer.invoke === 'function') {
        return window.electron.ipcRenderer.invoke(channel, ...args);
      }
      return Promise.reject(new Error('Vnite ipcRenderer unavailable'));
    };

    const webdavLogViewerApi = {
      getInitData: () => invokeIpc(IPC.getLogs),
      triggerSync: () => invokeIpc(IPC.triggerSync),
      clearLogs: () => invokeIpc(IPC.clearLogs),
      revealLogFile: () => invokeIpc(IPC.revealLogFile),
      closeWindow: () => { closeOverlay(); return Promise.resolve(true); },
      onLogAppend: (cb) => {
        if (typeof cb === 'function') logListeners.add(cb);
        return () => logListeners.delete(cb);
      },
      onSyncState: (cb) => {
        if (typeof cb === 'function') syncStateListeners.add(cb);
        return () => syncStateListeners.delete(cb);
      },
      onReopen: (cb) => {
        if (typeof cb === 'function') reopenListeners.add(cb);
        return () => reopenListeners.delete(cb);
      }
    };

    const realDoc = document;
    const scopedDocument = {
      getElementById: (id) => shadow.getElementById(id),
      querySelector: (sel) => shadow.querySelector(sel),
      querySelectorAll: (sel) => shadow.querySelectorAll(sel),
      createElement: (tag) => realDoc.createElement(tag),
      createDocumentFragment: () => realDoc.createDocumentFragment(),
      documentElement: shell
    };

    const scopedWindow = {
      webdavLogViewer: webdavLogViewerApi,
      addEventListener: (type, handler) => {
        if (type === 'keydown' && typeof handler === 'function') {
          const wrapped = (e) => {
            if (!isOpen) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            }
            const realTarget = (typeof e.composedPath === 'function' && e.composedPath()[0]) || e.target;
            handler({ key: e.key, target: realTarget });
          };
          keydownHandlers.push(wrapped);
          window.addEventListener('keydown', wrapped, true);
        }
      }
    };

    try {
      const boot = (document, window) => {
${tpl.script}
      };
      boot(scopedDocument, scopedWindow);
    } catch (err) {
      console.error('[WebDAV-Sync] Log overlay boot failed:', err);
    }

    window.__webdavLogOverlay = {
      open: openOverlay,
      close: closeOverlay,
      pushLog: (entry) => {
        for (const fn of logListeners) {
          try { fn(entry); } catch {}
        }
      },
      setSyncState: (syncing) => {
        for (const fn of syncStateListeners) {
          try { fn(Boolean(syncing)); } catch {}
        }
      },
      teardown: () => {
        closeOverlay();
        for (const h of keydownHandlers) {
          try { window.removeEventListener('keydown', h, true); } catch {}
        }
        keydownHandlers.length = 0;
        logListeners.clear();
        syncStateListeners.clear();
        reopenListeners.clear();
        if (host.parentNode) host.parentNode.removeChild(host);
        delete window.__webdavLogOverlay;
      }
    };

    openOverlay();
    return 'mounted';
  })();`
}

function buildPushLogScript(entry) {
  return `(() => { if (window.__webdavLogOverlay) window.__webdavLogOverlay.pushLog(${JSON.stringify(entry)}); })();`
}

function buildPushSyncStateScript(syncing) {
  return `(() => { if (window.__webdavLogOverlay) window.__webdavLogOverlay.setSyncState(${JSON.stringify(Boolean(syncing))}); })();`
}

function buildCloseLogOverlayScript() {
  return `(() => { if (window.__webdavLogOverlay) window.__webdavLogOverlay.close(); })();`
}

function buildUnmountLogOverlayScript() {
  return `(() => {
    if (window.__webdavLogOverlay && typeof window.__webdavLogOverlay.teardown === 'function') {
      window.__webdavLogOverlay.teardown();
      return 'teardown';
    }
    const host = document.getElementById(${JSON.stringify(OVERLAY_HOST_ID)});
    if (host) host.remove();
    return 'removed';
  })();`
}

module.exports = {
  SETTINGS_ENTRY_ID,
  OVERLAY_HOST_ID,
  parseLogViewerTemplate,
  buildMountSettingsLogButtonScript,
  buildUnmountSettingsLogButtonScript,
  buildOpenLogOverlayScript,
  buildPushLogScript,
  buildPushSyncStateScript,
  buildCloseLogOverlayScript,
  buildUnmountLogOverlayScript
}
