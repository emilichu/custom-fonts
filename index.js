import { eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { t } from '../../../i18n.js';
import { uuidv4 } from '../../../utils.js';

const MODULE_NAME = 'customFonts';
const STYLE_EL_ID = 'custom-fonts-injected-style';
const FACE_STYLE_EL_ID = 'custom-fonts-faces-style';

const DEFAULT_SETTINGS = {
    fonts: [],          // [{ id, name, family, format, dataUrl }]
    activeFontId: null, // id of currently applied font, or null for default
};

const ACCEPTED_EXTS = ['ttf', 'otf', 'woff', 'woff2'];
const FORMAT_BY_EXT = {
    ttf: 'truetype',
    otf: 'opentype',
    woff: 'woff',
    woff2: 'woff2',
};
const MAX_FONT_BYTES = 8 * 1024 * 1024; // 8 MB safety cap

/** @returns {{fonts: Array<{id:string,name:string,family:string,format:string,dataUrl:string}>, activeFontId: string|null}} */
function settings() {
    return extension_settings[MODULE_NAME];
}

function ensureSettings() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || structuredClone(DEFAULT_SETTINGS);
    const s = extension_settings[MODULE_NAME];
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) s[key] = structuredClone(DEFAULT_SETTINGS[key]);
    }
    if (s.activeFontId && !s.fonts.some(f => f.id === s.activeFontId)) {
        s.activeFontId = null;
    }
}

function save() {
    saveSettingsDebounced();
}

function findFont(id) {
    return settings().fonts.find(f => f.id === id) || null;
}

// -------- Font registration --------

/**
 * Parse a data URL back into a Uint8Array (for FontFace API).
 * @param {string} dataUrl
 * @returns {Uint8Array}
 */
function dataUrlToBytes(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const b64 = dataUrl.slice(comma + 1);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/**
 * Register a font with document.fonts via FontFace API.
 * If FontFace isn't available for some reason, fall back to @font-face injection.
 * @param {{id:string,name:string,family:string,format:string,dataUrl:string}} font
 */
async function registerFont(font) {
    if (typeof FontFace === 'function') {
        try {
            const bytes = dataUrlToBytes(font.dataUrl);
            const face = new FontFace(font.family, bytes);
            await face.load();
            // Remove any prior face for the same family before adding (re-registration on reload).
            for (const existing of document.fonts) {
                if (existing.family === font.family) document.fonts.delete(existing);
            }
            document.fonts.add(face);
            return;
        } catch (err) {
            console.warn(`[${MODULE_NAME}] FontFace API failed for "${font.family}", falling back to @font-face injection.`, err);
        }
    }
    injectFontFaceFallback(font);
}

/**
 * Re-render the <style> element holding @font-face rules for *all* registered fonts.
 * Used as a fallback path and to keep the DOM authoritative if FontFace API isn't honored.
 */
function rebuildFaceStyleElement() {
    let el = document.getElementById(FACE_STYLE_EL_ID);
    if (!el) {
        el = document.createElement('style');
        el.id = FACE_STYLE_EL_ID;
        document.head.appendChild(el);
    }
    const css = settings().fonts.map(f =>
        `@font-face { font-family: ${JSON.stringify(f.family)}; src: url(${JSON.stringify(f.dataUrl)}) format(${JSON.stringify(f.format)}); font-display: swap; }`
    ).join('\n');
    el.textContent = css;
}

function injectFontFaceFallback() {
    rebuildFaceStyleElement();
}

/**
 * Apply the active font to chat messages via injected style.
 * Targets .mes_text, .mes_reasoning, .mes_bias. Code/pre/tt are left alone so monospace blocks stay monospace.
 */
function applyActiveFont() {
    let el = document.getElementById(STYLE_EL_ID);
    if (!el) {
        el = document.createElement('style');
        el.id = STYLE_EL_ID;
        document.head.appendChild(el);
    }
    const active = settings().activeFontId ? findFont(settings().activeFontId) : null;
    if (!active) {
        el.textContent = '';
        return;
    }
    const fam = JSON.stringify(active.family);
    el.textContent = `
.mes_text, .mes_reasoning, .mes_bias {
    font-family: ${fam}, var(--mainFontFamily) !important;
}
.mes_text code, .mes_text pre, .mes_text tt, .mes_text kbd, .mes_text samp,
.mes_reasoning code, .mes_reasoning pre, .mes_reasoning tt {
    font-family: var(--monoFontFamily, ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace) !important;
}
`;
}

// -------- File handling --------

/**
 * @param {File} file
 * @returns {Promise<string>} data URL
 */
function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(/** @type {string} */(reader.result));
        reader.onerror = () => reject(reader.error || new Error('Read failed'));
        reader.readAsDataURL(file);
    });
}

function extOf(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

function familyFromFileName(name) {
    const base = name.replace(/\.[^.]+$/, '');
    // Strip common weight/style suffixes for a cleaner family token; keep it as-is if it doesn't match.
    return base.replace(/[_-]+/g, ' ').trim() || 'CustomFont';
}

/**
 * Add a single file to the collection. Returns the new font record on success.
 * @param {File} file
 */
async function addFontFile(file) {
    const ext = extOf(file.name);
    if (!ACCEPTED_EXTS.includes(ext)) {
        toastr.warning(t`Unsupported font format: .${ext}. Use .ttf, .otf, .woff, or .woff2.`);
        return null;
    }
    if (file.size > MAX_FONT_BYTES) {
        toastr.warning(t`Font file is too large (max 8 MB).`);
        return null;
    }
    const family = familyFromFileName(file.name);
    const s = settings();
    if (s.fonts.some(f => f.family.toLowerCase() === family.toLowerCase())) {
        toastr.warning(t`A font named "${family}" is already loaded. Rename the file or remove the existing one first.`);
        return null;
    }
    const dataUrl = await readAsDataUrl(file);
    const font = {
        id: uuidv4(),
        name: file.name,
        family,
        format: FORMAT_BY_EXT[ext],
        dataUrl,
    };
    s.fonts.push(font);
    save();
    await registerFont(font);
    rebuildFaceStyleElement(); // keep @font-face rules in sync as a safety net
    return font;
}

async function removeFont(id) {
    const s = settings();
    const idx = s.fonts.findIndex(f => f.id === id);
    if (idx < 0) return;
    const font = s.fonts[idx];
    const popup = new Popup(t`Remove font "${font.family}"?`, POPUP_TYPE.CONFIRM);
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    s.fonts.splice(idx, 1);
    if (s.activeFontId === id) s.activeFontId = null;

    // Drop the FontFace entry as well.
    if (typeof FontFace === 'function') {
        for (const existing of document.fonts) {
            if (existing.family === font.family) document.fonts.delete(existing);
        }
    }
    save();
    rebuildFaceStyleElement();
    applyActiveFont();
    renderSettingsList();
    refreshActiveSelect();
}

function setActiveFont(id) {
    const s = settings();
    s.activeFontId = id || null;
    save();
    applyActiveFont();
}

// -------- UI --------

function buildSettingsDrawer() {
    const html = `
        <div id="cf_settings_container" class="extension_container">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>${t`Custom Fonts`}</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <small class="text_muted">${t`Load .ttf / .otf / .woff / .woff2 files from your computer and apply one to chat messages. Stored in your settings — no server upload.`}</small>

                    <div id="cf_active_row" class="cf-row">
                        <label for="cf_active_select">${t`Chat font`}</label>
                        <select id="cf_active_select" class="text_pole"></select>
                    </div>

                    <div id="cf_pick_row" class="cf-row">
                        <input id="cf_file_input" type="file" accept=".ttf,.otf,.woff,.woff2" multiple hidden>
                        <div id="cf_pick_btn" class="menu_button menu_button_icon" title="${t`Pick font files`}">
                            <i class="fa-solid fa-folder-open"></i>
                            <span>${t`Add font…`}</span>
                        </div>
                    </div>

                    <div id="cf_fonts_list"></div>
                </div>
            </div>
        </div>
    `;
    const target = document.getElementById('extensions_settings');
    if (!target) return;
    target.insertAdjacentHTML('beforeend', html);

    document.getElementById('cf_pick_btn').addEventListener('click', () => {
        document.getElementById('cf_file_input').click();
    });
    document.getElementById('cf_file_input').addEventListener('change', onFilesPicked);
    document.getElementById('cf_active_select').addEventListener('change', (ev) => {
        setActiveFont(/** @type {HTMLSelectElement} */(ev.target).value);
        renderSettingsList();
    });

    renderSettingsList();
    refreshActiveSelect();
}

/** @param {Event} ev */
async function onFilesPicked(ev) {
    const input = /** @type {HTMLInputElement} */(ev.target);
    const files = Array.from(input.files || []);
    input.value = '';
    if (files.length === 0) return;

    let added = 0;
    for (const file of files) {
        const rec = await addFontFile(file);
        if (rec) added++;
    }
    if (added > 0) {
        toastr.success(t`Added ${added} font(s).`);
        renderSettingsList();
        refreshActiveSelect();
    }
}

function renderSettingsList() {
    const list = document.getElementById('cf_fonts_list');
    if (!list) return;
    list.innerHTML = '';
    const s = settings();
    if (s.fonts.length === 0) {
        const empty = document.createElement('small');
        empty.className = 'text_muted';
        empty.textContent = t`No fonts loaded yet. Click "Add font…" to pick one or more files.`;
        list.appendChild(empty);
        return;
    }
    for (const font of s.fonts) {
        const row = document.createElement('div');
        row.className = 'cf-font-row';

        const preview = document.createElement('div');
        preview.className = 'cf-font-preview';
        preview.style.fontFamily = `"${font.family}", var(--mainFontFamily)`;
        preview.textContent = font.family;

        const meta = document.createElement('div');
        meta.className = 'cf-font-meta text_muted';
        meta.textContent = `${font.name} · ${font.format}`;

        const text = document.createElement('div');
        text.className = 'cf-font-text';
        text.append(preview, meta);

        const buttons = document.createElement('div');
        buttons.className = 'cf-row-buttons';

        const applyBtn = mkIconBtn('fa-check', t`Apply to chat`, () => {
            setActiveFont(font.id);
            refreshActiveSelect();
            renderSettingsList();
        });
        if (s.activeFontId === font.id) applyBtn.classList.add('cf-active');

        const delBtn = mkIconBtn('fa-trash', t`Remove font`, () => removeFont(font.id));

        buttons.append(applyBtn, delBtn);
        row.append(text, buttons);
        list.appendChild(row);
    }
}

function refreshActiveSelect() {
    const sel = /** @type {HTMLSelectElement} */(document.getElementById('cf_active_select'));
    if (!sel) return;
    const s = settings();
    sel.innerHTML = '';

    const def = document.createElement('option');
    def.value = '';
    def.textContent = t`Default (Noto Sans)`;
    sel.appendChild(def);

    for (const font of s.fonts) {
        const opt = document.createElement('option');
        opt.value = font.id;
        opt.textContent = font.family;
        sel.appendChild(opt);
    }
    sel.value = s.activeFontId || '';
}

function mkIconBtn(icon, title, onClick) {
    const btn = document.createElement('div');
    btn.className = 'menu_button menu_button_icon';
    btn.title = title;
    btn.innerHTML = `<i class="fa-solid ${icon}"></i>`;
    btn.addEventListener('click', onClick);
    return btn;
}

// -------- Lifecycle --------

export async function init() {
    ensureSettings();

    // Register all stored fonts before applying, so the active one is ready to render.
    rebuildFaceStyleElement();
    for (const font of settings().fonts) {
        // Fire-and-forget; @font-face fallback covers us in the meantime.
        registerFont(font).catch(err => console.warn(`[${MODULE_NAME}] register failed for ${font.family}`, err));
    }
    applyActiveFont();

    buildSettingsDrawer();

    // Re-apply on settings reload (e.g. user switches account).
    eventSource.on(event_types.SETTINGS_UPDATED, () => {
        ensureSettings();
        rebuildFaceStyleElement();
        applyActiveFont();
        refreshActiveSelect();
        renderSettingsList();
    });
}
