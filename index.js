// Better Author's Note
// Author's notes you can save, reuse, scope to global / card / chat, and limit to a number of messages.

const MODULE = 'better_authors_note';
const PROMPT_KEY = 'better_authors_note_';
const MAX_TEXT = 100_000;
const MAX_DEPTH = 10_000;

const SCOPES = {
    global: { label: 'Global', icon: 'fa-globe', hint: 'Every chat' },
    card: { label: 'This card', icon: 'fa-id-card', hint: 'Every chat with this character, saved inside the card' },
    chat: { label: 'This chat', icon: 'fa-comments', hint: 'Only this chat' },
};
const SCOPE_ORDER = ['global', 'card', 'chat'];

// Values match SillyTavern's extension_prompt_types / extension_prompt_roles.
const POSITIONS = {
    before: { value: 2, label: 'Before main prompt' },
    after: { value: 0, label: 'After main prompt' },
    chat: { value: 1, label: 'In chat at depth' },
};
const ROLES = { system: 0, user: 1, assistant: 2 };
const NATIVE_POSITION = { 0: 'after', 1: 'chat', 2: 'before' };

// Generation types that redo or extend an existing reply. They inject notes but never use up a limit.
const NO_COUNT_TYPES = new Set(['swipe', 'regenerate', 'continue', 'quiet', 'impersonate', 'first_message']);

const ctx = () => SillyTavern.getContext();

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/** Turns anything that claims to be a note into a valid note. */
function normalizeNote(raw = {}) {
    const position = Object.hasOwn(POSITIONS, raw.position) ? raw.position : 'chat';
    const role = Object.hasOwn(ROLES, raw.role) ? raw.role : 'system';
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : ctx().uuidv4(),
        title: String(raw.title ?? '').slice(0, 200),
        text: String(raw.text ?? '').slice(0, MAX_TEXT),
        enabled: raw.enabled !== false,
        position,
        depth: clampInt(raw.depth, 0, MAX_DEPTH, 4),
        role,
        interval: clampInt(raw.interval, 1, 1000, 1),
        limit: clampInt(raw.limit, 0, 100_000, 0),
        scan: !!raw.scan,
        updated: Number(raw.updated) || Date.now(),
    };
}

function noteTitle(note) {
    if (note.title.trim()) return note.title.trim();
    const firstLine = note.text.trim().split('\n')[0];
    return firstLine ? firstLine.slice(0, 60) : 'Untitled note';
}

function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE] || typeof all[MODULE] !== 'object') all[MODULE] = {};
    const s = all[MODULE];
    if (typeof s.enabled !== 'boolean') s.enabled = true;
    if (typeof s.replaceBuiltIn !== 'boolean') s.replaceBuiltIn = true;
    if (!Array.isArray(s.global)) s.global = [];
    if (!Array.isArray(s.library)) s.library = [];
    return s;
}

function hasChat() {
    return !!ctx().chatId;
}

function currentCharacter() {
    const c = ctx();
    if (c.groupId || c.characterId === undefined || c.characterId === null) return null;
    return c.characters[c.characterId] ?? null;
}

/** Chat data lives in chat metadata. Returns null when no chat is open. */
function chatData() {
    if (!hasChat()) return null;
    const meta = ctx().chatMetadata;
    if (!meta[MODULE] || typeof meta[MODULE] !== 'object') meta[MODULE] = {};
    const d = meta[MODULE];
    if (!Array.isArray(d.notes)) d.notes = [];
    if (!d.usage || typeof d.usage !== 'object') d.usage = {};
    return d;
}

/** Card notes live inside the character card (data.extensions), so they travel with exported cards. */
function cardNotes() {
    const character = currentCharacter();
    if (!character) return null;
    if (!character.data) character.data = {};
    if (!character.data.extensions) character.data.extensions = {};
    const ext = character.data.extensions;
    if (!ext[MODULE] || typeof ext[MODULE] !== 'object') ext[MODULE] = {};
    if (!Array.isArray(ext[MODULE].notes)) ext[MODULE].notes = [];
    return ext[MODULE].notes;
}

/** The array that owns a scope, or null when the scope is unavailable right now. */
function notesOf(scope) {
    if (scope === 'global') return settings().global;
    if (scope === 'library') return settings().library;
    if (scope === 'chat') return chatData()?.notes ?? null;
    if (scope === 'card') return cardNotes();
    return null;
}

function findNote(scope, id) {
    return notesOf(scope)?.find(n => n.id === id) ?? null;
}

function cleanAll() {
    for (const scope of ['global', 'library', 'chat', 'card']) {
        const list = notesOf(scope);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) list[i] = normalizeNote(list[i]);
    }
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

const cardSaveTimers = new Map();
let saveStatusListener = null;

function reportSave(state) {
    if (saveStatusListener) saveStatusListener(state);
}

function saveScope(scope) {
    const c = ctx();
    if (scope === 'global' || scope === 'library') {
        c.saveSettingsDebounced();
        reportSave('saved');
    } else if (scope === 'chat') {
        c.saveMetadataDebounced();
        reportSave('saved');
    } else if (scope === 'card') {
        const chid = c.characterId;
        const character = currentCharacter();
        if (!character) return;
        reportSave('saving');
        clearTimeout(cardSaveTimers.get(chid));
        cardSaveTimers.set(chid, setTimeout(async () => {
            cardSaveTimers.delete(chid);
            try {
                await ctx().writeExtensionField(chid, MODULE, { notes: character.data.extensions[MODULE].notes });
                reportSave('saved');
            } catch (err) {
                console.error('[Better Author\'s Note] Card save failed', err);
                reportSave('error');
                toastr.error('Could not save the note to the character card. Your text is still in the editor.', 'Better Author\'s Note');
            }
        }, 600));
    }
}

// ---------------------------------------------------------------------------
// Timing: intervals and message limits
// ---------------------------------------------------------------------------

function userMessageCount() {
    const chat = ctx().chat;
    return Array.isArray(chat) ? chat.filter(m => m.is_user).length : 0;
}

function usageOf(noteId) {
    return Number(chatData()?.usage?.[noteId]) || 0;
}

/**
 * Where a note stands in the open chat.
 * state: 'off' | 'empty' | 'spent' | 'waiting' | 'ready'
 */
function noteStatus(note, userCount = userMessageCount()) {
    const used = usageOf(note.id);
    const remaining = note.limit > 0 ? Math.max(0, note.limit - used) : Infinity;
    const base = { used, remaining, wait: 0 };
    if (!note.enabled) return { ...base, state: 'off' };
    if (!note.text.trim()) return { ...base, state: 'empty' };
    if (remaining === 0) return { ...base, state: 'spent' };
    if (note.interval > 1) {
        const r = userCount % note.interval;
        if (userCount === 0 || r !== 0) {
            return { ...base, state: 'waiting', wait: userCount === 0 ? note.interval : note.interval - r };
        }
    }
    return { ...base, state: 'ready' };
}

function statusText(note, status) {
    const limitPart = note.limit > 0 ? ` · ${status.remaining} of ${note.limit} left` : '';
    switch (status.state) {
        case 'off': return 'Off';
        case 'empty': return 'No text yet';
        case 'spent': return `Used up (${note.limit} of ${note.limit})`;
        case 'waiting': return `Waits ${status.wait} more user message${status.wait === 1 ? '' : 's'}${limitPart}`;
        default: return `Fires next reply${limitPart}`;
    }
}

/** Notes that apply here, most general first so the most specific note sits closest to the reply. */
function applicableNotes() {
    const out = [];
    if (!hasChat()) return out;
    for (const scope of SCOPE_ORDER) {
        for (const note of notesOf(scope) ?? []) out.push({ scope, note });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Prompt injection
// ---------------------------------------------------------------------------

const setKeys = new Set();
let pendingUse = null;

function clearInjections() {
    const c = ctx();
    for (const key of setKeys) c.setExtensionPrompt(key, '', -1, 0);
    setKeys.clear();
}

/** Groups the notes that fire now by placement. */
function buildInjections() {
    const userCount = userMessageCount();
    const groups = new Map();
    const fired = [];
    for (const item of applicableNotes()) {
        if (noteStatus(item.note, userCount).state !== 'ready') continue;
        const n = item.note;
        const depth = n.position === 'chat' ? n.depth : 0;
        const role = n.position === 'chat' ? n.role : 'system';
        const key = `${n.position}|${depth}|${role}`;
        if (!groups.has(key)) groups.set(key, { position: n.position, depth, role, scan: false, parts: [] });
        const g = groups.get(key);
        g.parts.push({ scope: item.scope, note: n });
        g.scan = g.scan || n.scan;
        fired.push(item);
    }
    return { groups: [...groups.values()], fired };
}

function applyInjections() {
    clearInjections();
    if (!settings().enabled || !hasChat()) return [];
    const c = ctx();
    const { groups, fired } = buildInjections();
    groups.forEach((g, i) => {
        const key = `${PROMPT_KEY}${String(i).padStart(3, '0')}`;
        const text = g.parts.map(p => p.note.text.trim()).join('\n\n');
        c.setExtensionPrompt(key, text, POSITIONS[g.position].value, g.depth, g.scan, ROLES[g.role]);
        setKeys.add(key);
    });
    return fired;
}

globalThis.betterAuthorsNoteInterceptor = async function (_chat, _contextSize, _abort, type) {
    try {
        const fired = applyInjections();
        pendingUse = NO_COUNT_TYPES.has(type) ? null : {
            chatId: ctx().chatId,
            ids: fired.filter(f => f.note.limit > 0).map(f => f.note.id),
        };
    } catch (err) {
        console.error('[Better Author\'s Note] Injection failed', err);
    }
};

function onMessageReceived(_messageId, type) {
    const pending = pendingUse;
    pendingUse = null;
    if (!pending || NO_COUNT_TYPES.has(type) || !pending.ids.length) return;
    if (pending.chatId !== ctx().chatId) return;
    const data = chatData();
    if (!data) return;
    for (const id of pending.ids) {
        data.usage[id] = (Number(data.usage[id]) || 0) + 1;
        const item = applicableNotes().find(x => x.note.id === id);
        if (item && data.usage[id] >= item.note.limit) {
            toastr.info(`"${noteTitle(item.note)}" finished its ${item.note.limit} message${item.note.limit === 1 ? '' : 's'} in this chat.`, 'Better Author\'s Note');
        }
    }
    ctx().saveMetadataDebounced();
    applyInjections();
    ui.refresh();
}

// ---------------------------------------------------------------------------
// Note operations (shared by the panel and slash commands)
// ---------------------------------------------------------------------------

function scopeAvailable(scope) {
    return notesOf(scope) !== null;
}

function unavailableReason(scope) {
    if (scope === 'chat' && !hasChat()) return 'Open a chat first.';
    if (scope === 'card') {
        if (!hasChat()) return 'Open a chat with a character first.';
        if (ctx().groupId) return 'Card notes are for one-on-one chats. Use This chat in groups.';
    }
    return '';
}

function addNote(scope, raw) {
    const list = notesOf(scope);
    if (!list) return null;
    const note = normalizeNote({ ...raw, id: undefined, updated: Date.now() });
    list.push(note);
    saveScope(scope);
    if (scope !== 'library') applyInjections();
    return note;
}

function removeNote(scope, id) {
    const list = notesOf(scope);
    if (!list) return false;
    const i = list.findIndex(n => n.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    saveScope(scope);
    applyInjections();
    return true;
}

function moveNote(fromScope, id, toScope) {
    if (fromScope === toScope) return true;
    const from = notesOf(fromScope);
    const to = notesOf(toScope);
    if (!from || !to) return false;
    const i = from.findIndex(n => n.id === id);
    if (i < 0) return false;
    const [note] = from.splice(i, 1);
    to.push(note);
    saveScope(fromScope);
    saveScope(toScope);
    applyInjections();
    return true;
}

function resetUsage(id) {
    const data = chatData();
    if (!data) return;
    delete data.usage[id];
    ctx().saveMetadataDebounced();
    applyInjections();
}

function importNativeNote() {
    const meta = ctx().chatMetadata;
    const text = String(meta?.note_prompt ?? '').trim();
    if (!hasChat() || !text) return null;
    return addNote('chat', {
        title: 'Imported Author\'s Note',
        text,
        position: NATIVE_POSITION[meta.note_position] ?? 'chat',
        depth: meta.note_depth,
        role: Object.keys(ROLES).find(k => ROLES[k] === Number(meta.note_role)) ?? 'system',
        interval: meta.note_interval || 1,
    });
}

// ---------------------------------------------------------------------------
// DOM helper
// ---------------------------------------------------------------------------

function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked') el.checked = !!v;
        else el.setAttribute(k, v === true ? '' : v);
    }
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
}

const icon = (name, extra = '') => h('i', { class: `fa-solid ${name} ${extra}`.trim(), 'aria-hidden': 'true' });

function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

const VIEWS = {
    active: { label: 'Active here', icon: 'fa-bolt' },
    global: { label: 'Global', icon: SCOPES.global.icon },
    card: { label: 'This card', icon: SCOPES.card.icon },
    chat: { label: 'This chat', icon: SCOPES.chat.icon },
    library: { label: 'Library', icon: 'fa-book-bookmark' },
};

const ui = {
    root: null,
    view: 'active',
    search: '',
    selected: null, // { scope, id }
    popup: null,

    async open(view) {
        if (this.root?.isConnected) {
            if (view) { this.view = view; this.render(); }
            return;
        }
        cleanAll();
        if (view) this.view = view;
        this.root = h('div', { class: 'ban-panel' });
        this.render();
        const c = ctx();
        this.popup = new c.Popup(this.root, c.POPUP_TYPE.TEXT, '', {
            wide: true, large: true, allowVerticalScrolling: false, okButton: 'Close',
            onClose: () => { this.root = null; this.popup = null; saveStatusListener = null; },
        });
        await this.popup.show();
    },

    refresh() {
        if (this.root?.isConnected) this.render();
    },

    select(scope, id) {
        this.selected = id ? { scope, id } : null;
        this.render();
        this.root?.querySelector('.ban-editor input, .ban-editor textarea')?.focus();
    },

    render() {
        const root = this.root;
        if (!root) return;
        const scrollTop = root.querySelector('.ban-list')?.scrollTop ?? 0;
        if (this.selected && !findNote(this.selected.scope, this.selected.id)) this.selected = null;
        root.classList.toggle('ban-editing', !!this.selected);
        root.replaceChildren(this.renderHeader(), h('div', { class: 'ban-body' },
            this.renderNav(), this.renderList(), this.renderEditor()));
        const list = root.querySelector('.ban-list');
        if (list) list.scrollTop = scrollTop;
        // On phones the tabs are one scrolling row; keep the chosen one in view.
        const tabs = root.querySelector('.ban-nav-tabs');
        const activeTab = tabs?.querySelector('.ban-nav-item.active');
        if (tabs && activeTab && tabs.scrollWidth > tabs.clientWidth) {
            tabs.scrollLeft = activeTab.offsetLeft - (tabs.clientWidth - activeTab.offsetWidth) / 2;
        }
    },

    renderHeader() {
        const c = ctx();
        const character = currentCharacter();
        let where = 'No chat open';
        if (hasChat()) {
            if (c.groupId) where = `Group chat · ${c.groups.find(g => g.id == c.groupId)?.name ?? ''}`;
            else if (character) where = `${character.name} · ${c.chatId}`;
        }
        const enabled = settings().enabled;
        const nativeText = String(c.chatMetadata?.note_prompt ?? '').trim();
        return h('div', { class: 'ban-header' },
            h('div', { class: 'ban-brand' },
                icon('fa-feather-pointed', 'ban-brand-icon'),
                h('div', {},
                    h('div', { class: 'ban-title', text: 'Better Author\'s Note' }),
                    h('div', { class: 'ban-where', text: where, title: where }))),
            h('div', { class: 'ban-header-actions' },
                !enabled && h('span', { class: 'ban-warning' }, icon('fa-triangle-exclamation'), ' Injection is turned off in extension settings'),
                hasChat() && nativeText && h('button', {
                    class: 'menu_button', title: 'Copy the built-in Author\'s Note of this chat into a chat note',
                    onclick: () => {
                        const note = importNativeNote();
                        if (!note) return;
                        toastr.success('Copied into a chat note. Clear the built-in Author\'s Note if you don\'t want it sent twice.', 'Better Author\'s Note');
                        this.view = 'chat';
                        this.select('chat', note.id);
                    },
                }, icon('fa-file-import'), ' Import built-in note'),
                settings().replaceBuiltIn && hasChat() && h('button', {
                    class: 'menu_button', title: 'Open SillyTavern\'s original Author\'s Note panel',
                    onclick: async () => { await this.popup?.completeAffirmative(); openBuiltInNote(); },
                }, icon('fa-up-right-from-square'), ' Built-in note'),
                h('button', { class: 'menu_button', title: 'See exactly what the next reply will receive', onclick: () => showPreview() },
                    icon('fa-eye'), ' Preview'),
                h('button', { class: 'menu_button ban-primary', onclick: () => this.createInView() },
                    icon('fa-plus'), ' New note')));
    },

    createInView() {
        let scope = this.view === 'active' ? 'chat' : this.view;
        if (!scopeAvailable(scope)) scope = 'global';
        const note = addNote(scope, { title: '', text: '' });
        if (!note) return;
        if (this.view !== 'active') this.view = scope;
        this.select(scope, note.id);
    },

    renderNav() {
        const counts = {
            active: applicableNotes().filter(x => ['ready', 'waiting'].includes(noteStatus(x.note).state)).length,
            global: settings().global.length,
            card: notesOf('card')?.length ?? 0,
            chat: notesOf('chat')?.length ?? 0,
            library: settings().library.length,
        };
        const search = h('input', {
            type: 'search', class: 'text_pole ban-search', placeholder: 'Search notes', value: this.search,
            'aria-label': 'Search notes',
            oninput: debounce(e => {
                this.search = e.target.value;
                this.root?.querySelector('.ban-list')?.replaceWith(this.renderList());
            }, 200),
        });
        return h('nav', { class: 'ban-nav' },
            search,
            h('div', { class: 'ban-nav-tabs' }, Object.entries(VIEWS).map(([key, v]) => {
                const disabled = (key === 'card' || key === 'chat') && !scopeAvailable(key);
                return h('button', {
                    class: `ban-nav-item ban-scope-${key}${this.view === key ? ' active' : ''}`,
                    'aria-pressed': String(this.view === key),
                    title: disabled ? unavailableReason(key) : (SCOPES[key]?.hint ?? ''),
                    onclick: () => { this.view = key; this.selected = null; this.render(); },
                }, icon(v.icon), h('span', { text: v.label }), h('span', { class: 'ban-count', text: disabled ? '–' : counts[key] }));
            })));
    },

    itemsForView() {
        let items;
        if (this.view === 'active') items = applicableNotes();
        else items = (notesOf(this.view) ?? []).map(note => ({ scope: this.view, note }));
        const q = this.search.trim().toLowerCase();
        if (q) items = items.filter(({ note }) => `${note.title}\n${note.text}`.toLowerCase().includes(q));
        return items;
    },

    renderList() {
        const list = h('div', { class: 'ban-list', role: 'list' });
        if ((this.view === 'card' || this.view === 'chat') && !scopeAvailable(this.view)) {
            list.append(h('div', { class: 'ban-empty' }, icon('fa-circle-info'), h('p', { text: unavailableReason(this.view) })));
            return list;
        }
        const items = this.itemsForView();
        if (!items.length) {
            const msg = this.search ? 'No notes match your search.'
                : this.view === 'active' ? (hasChat() ? 'No notes apply to this chat yet. Make one with New note.' : 'Open a chat to see which notes apply.')
                    : this.view === 'library' ? 'Saved notes you can reuse anywhere. Save a note here from its editor.'
                        : 'No notes here yet.';
            list.append(h('div', { class: 'ban-empty' }, icon(VIEWS[this.view].icon), h('p', { text: msg })));
            return list;
        }
        for (const { scope, note } of items) list.append(this.renderItem(scope, note));
        return list;
    },

    renderItem(scope, note) {
        const isLibrary = scope === 'library';
        const status = isLibrary ? null : noteStatus(note);
        const selected = this.selected?.id === note.id;
        const preview = note.text.trim().replace(/\s+/g, ' ').slice(0, 120);
        return h('div', {
            class: `ban-item${selected ? ' selected' : ''}${status ? ` ban-state-${status.state}` : ''}`,
            role: 'listitem',
        },
        !isLibrary && h('input', {
            type: 'checkbox', checked: note.enabled, title: note.enabled ? 'Turn off' : 'Turn on',
            'aria-label': `Turn ${noteTitle(note)} ${note.enabled ? 'off' : 'on'}`,
            onchange: (e) => {
                note.enabled = e.target.checked;
                saveScope(scope);
                applyInjections();
                this.render();
            },
        }),
        h('button', { class: 'ban-item-main', onclick: () => this.select(scope, note.id) },
            h('div', { class: 'ban-item-top' },
                h('span', { class: 'ban-item-title', text: noteTitle(note) }),
                h('span', { class: `ban-badge ban-scope-${scope}` }, icon(VIEWS[scope].icon), ' ', VIEWS[scope].label)),
            preview && h('div', { class: 'ban-item-preview', text: preview }),
            h('div', { class: 'ban-item-meta' },
                status && h('span', { class: 'ban-status', text: statusText(note, status) }),
                h('span', { text: placementText(note) }))));
    },

    renderEditor() {
        const sel = this.selected;
        const note = sel ? findNote(sel.scope, sel.id) : null;
        if (!note) {
            return h('section', { class: 'ban-editor ban-editor-empty' },
                icon('fa-feather-pointed'),
                h('p', { text: 'Pick a note to edit it, or make a new one.' }),
                h('ul', {},
                    h('li', { text: 'Global notes go into every chat.' }),
                    h('li', { text: 'Card notes are saved inside the character card and follow it everywhere.' }),
                    h('li', { text: 'Chat notes stay in this chat only.' }),
                    h('li', { text: 'A message limit turns a note off by itself after that many replies.' })));
        }
        return noteEditor(sel.scope, note, this);
    },
};

function placementText(note) {
    if (note.position !== 'chat') return POSITIONS[note.position].label;
    const every = note.interval > 1 ? ` · every ${note.interval} user msgs` : '';
    return `Depth ${note.depth} as ${note.role}${every}`;
}

function field(label, control, help) {
    return h('label', { class: 'ban-field' }, h('span', { class: 'ban-label', text: label }), control,
        help && h('small', { class: 'ban-help', text: help }));
}

function noteEditor(scope, note, panel) {
    const isLibrary = scope === 'library';
    const saveState = h('span', { class: 'ban-save-state', role: 'status', 'aria-live': 'polite' });
    saveStatusListener = (state) => {
        saveState.dataset.state = state;
        saveState.textContent = state === 'saving' ? 'Saving…' : state === 'error' ? 'Save failed' : 'Saved';
    };

    const refreshList = debounce(() => {
        const list = panel.root?.querySelector('.ban-list');
        const nav = panel.root?.querySelector('.ban-nav');
        if (!list || !nav) return;
        const scrollTop = list.scrollTop;
        const search = nav.querySelector('.ban-search');
        const hadFocus = document.activeElement === search;
        list.replaceWith(panel.renderList());
        nav.replaceWith(panel.renderNav());
        panel.root.querySelector('.ban-list').scrollTop = scrollTop;
        if (hadFocus) panel.root.querySelector('.ban-search')?.focus();
    }, 250);

    const commit = () => {
        note.updated = Date.now();
        saveScope(scope);
        if (!isLibrary) applyInjections();
        refreshList();
    };

    const tokenCount = h('small', { class: 'ban-help' });
    const countTokens = debounce(async () => {
        try {
            const n = await ctx().getTokenCountAsync(ctx().substituteParams(note.text));
            tokenCount.textContent = `${n} tokens`;
        } catch {
            tokenCount.textContent = '';
        }
    }, 400);
    countTokens();

    const titleInput = h('input', {
        type: 'text', class: 'text_pole', value: note.title, placeholder: 'Name it so you can find it later', maxlength: '200',
        oninput: e => { note.title = e.target.value; commit(); },
    });

    const textArea = h('textarea', {
        class: 'text_pole ban-textarea', rows: '9', value: note.text,
        placeholder: 'What the AI should keep in mind. Macros like {{user}} and {{char}} work.',
        oninput: e => { note.text = e.target.value.slice(0, MAX_TEXT); commit(); countTokens(); },
    });

    const depthInput = h('input', {
        type: 'number', class: 'text_pole', min: '0', max: String(MAX_DEPTH), value: String(note.depth),
        onchange: e => { note.depth = clampInt(e.target.value, 0, MAX_DEPTH, 4); e.target.value = note.depth; commit(); },
    });
    const roleSelect = h('select', { class: 'text_pole', onchange: e => { note.role = e.target.value; commit(); } },
        Object.keys(ROLES).map(r => h('option', { value: r, selected: note.role === r, text: r[0].toUpperCase() + r.slice(1) })));
    const chatOnly = h('div', { class: 'ban-row', hidden: note.position !== 'chat' },
        field('Depth', depthInput, '0 = after the last message'),
        field('Role', roleSelect));
    const positionSelect = h('select', {
        class: 'text_pole',
        onchange: e => { note.position = e.target.value; chatOnly.hidden = note.position !== 'chat'; commit(); },
    }, Object.entries(POSITIONS).map(([k, v]) => h('option', { value: k, selected: note.position === k, text: v.label })));

    const intervalInput = h('input', {
        type: 'number', class: 'text_pole', min: '1', max: '1000', value: String(note.interval),
        onchange: e => { note.interval = clampInt(e.target.value, 1, 1000, 1); e.target.value = note.interval; commit(); panel.render(); },
    });

    // Message limit
    const limitInput = h('input', {
        type: 'number', class: 'text_pole', min: '0', max: '100000', value: String(note.limit),
        onchange: e => setLimit(e.target.value),
    });
    function setLimit(value) {
        note.limit = clampInt(value, 0, 100_000, 0);
        commit();
        panel.render();
    }
    const chips = h('div', { class: 'ban-chips', role: 'group', 'aria-label': 'Quick limits' },
        [[0, 'No limit'], [1, 'Next reply only'], [3, '3'], [5, '5'], [10, '10']].map(([v, label]) =>
            h('button', { class: `ban-chip${note.limit === v ? ' active' : ''}`, 'aria-pressed': String(note.limit === v), onclick: () => setLimit(v) }, label)));

    let usageLine = null;
    if (!isLibrary && note.limit > 0) {
        const status = noteStatus(note);
        usageLine = h('div', { class: 'ban-usage' },
            hasChat()
                ? h('span', { text: `Used ${status.used} of ${note.limit} in this chat.` })
                : h('span', { text: 'Uses are counted per chat.' }),
            hasChat() && status.used > 0 && h('button', {
                class: 'menu_button', onclick: () => { resetUsage(note.id); panel.render(); },
            }, icon('fa-rotate-left'), ' Reset count'));
    }

    const scanBox = h('label', { class: 'checkbox_label' },
        h('input', { type: 'checkbox', checked: note.scan, onchange: e => { note.scan = e.target.checked; commit(); } }),
        h('span', { text: 'Let World Info / lorebooks scan this note' }));

    // Scope switcher (or "add to" buttons for library notes)
    const scopeControl = isLibrary
        ? h('div', { class: 'ban-field' },
            h('span', { class: 'ban-label', text: 'Use this note in' }),
            h('div', { class: 'ban-segment' }, SCOPE_ORDER.map(s => h('button', {
                class: `ban-scope-${s}`, disabled: !scopeAvailable(s), title: unavailableReason(s) || SCOPES[s].hint,
                onclick: () => {
                    const copy = addNote(s, { ...note, enabled: true });
                    if (!copy) return;
                    toastr.success(`Added to ${SCOPES[s].label}.`, 'Better Author\'s Note');
                    panel.view = s;
                    panel.select(s, copy.id);
                },
            }, icon(SCOPES[s].icon), ' ', SCOPES[s].label))))
        : h('div', { class: 'ban-field' },
            h('span', { class: 'ban-label', text: 'Applies to' }),
            h('div', { class: 'ban-segment', role: 'radiogroup' }, SCOPE_ORDER.map(s => h('button', {
                class: `ban-scope-${s}${s === scope ? ' active' : ''}`, role: 'radio', 'aria-checked': String(s === scope),
                disabled: s !== scope && !scopeAvailable(s), title: unavailableReason(s) || SCOPES[s].hint,
                onclick: () => {
                    if (s === scope) return;
                    if (moveNote(scope, note.id, s)) {
                        if (panel.view !== 'active') panel.view = s;
                        panel.select(s, note.id);
                    }
                },
            }, icon(SCOPES[s].icon), ' ', SCOPES[s].label))),
            h('small', { class: 'ban-help', text: SCOPES[scope].hint }));

    const actions = h('div', { class: 'ban-actions' },
        h('button', { class: 'menu_button ban-back', onclick: () => panel.select(null) }, icon('fa-arrow-left'), ' Back to list'),
        !isLibrary && h('button', {
            class: 'menu_button', title: 'Keep a copy in your library to reuse in other chats',
            onclick: () => { addNote('library', note); toastr.success('Saved to your library.', 'Better Author\'s Note'); panel.render(); },
        }, icon('fa-book-bookmark'), ' Save to library'),
        h('button', {
            class: 'menu_button', onclick: () => {
                const copy = addNote(scope, { ...note, title: `${noteTitle(note)} (copy)` });
                if (copy) panel.select(scope, copy.id);
            },
        }, icon('fa-clone'), ' Duplicate'),
        h('button', {
            class: 'menu_button ban-danger', onclick: async () => {
                const c = ctx();
                const ok = await c.callGenericPopup(`Delete "${noteTitle(note)}"? This can't be undone.`, c.POPUP_TYPE.CONFIRM);
                if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
                removeNote(scope, note.id);
                panel.select(null);
            },
        }, icon('fa-trash-can'), ' Delete'),
        saveState);

    return h('section', { class: `ban-editor ban-scope-${scope}`, 'aria-label': 'Edit note' },
        field('Title', titleInput),
        scopeControl,
        h('label', { class: 'ban-field' },
            h('span', { class: 'ban-label-row' }, h('span', { class: 'ban-label', text: 'Note' }), tokenCount),
            textArea),
        h('div', { class: 'ban-row' },
            field('Placement', positionSelect),
            field('Every N user messages', intervalInput, '1 = every reply')),
        chatOnly,
        h('div', { class: 'ban-field' },
            h('span', { class: 'ban-label', text: 'Message limit' }),
            h('div', { class: 'ban-limit-row' }, limitInput, chips),
            h('small', { class: 'ban-help', text: 'After this many AI replies in a chat, the note stops by itself. Swipes, regenerations and continues don\'t count.' }),
            usageLine),
        scanBox,
        actions);
}

async function showPreview() {
    const c = ctx();
    let body;
    if (!hasChat()) {
        body = h('p', { text: 'Open a chat to preview.' });
    } else if (!settings().enabled) {
        body = h('p', { text: 'Injection is turned off in the extension settings.' });
    } else {
        const { groups } = buildInjections();
        body = groups.length
            ? h('div', { class: 'ban-preview' }, groups.map(g => h('div', { class: 'ban-preview-group' },
                h('div', { class: 'ban-preview-head', text: g.position === 'chat' ? `In chat · depth ${g.depth} · ${g.role}` : POSITIONS[g.position].label }),
                g.parts.map(p => h('div', { class: 'ban-preview-part' },
                    h('span', { class: `ban-badge ban-scope-${p.scope}` }, icon(VIEWS[p.scope].icon), ' ', VIEWS[p.scope].label, ' · ', noteTitle(p.note)),
                    h('pre', { text: c.substituteParams(p.note.text.trim()) }))))))
            : h('p', { text: 'Nothing will be added to the next reply. Notes that are off, used up, empty or waiting for their interval are skipped.' });
    }
    await c.callGenericPopup(h('div', { class: 'ban-preview-wrap' }, h('h3', { text: 'Next reply receives' }), body),
        c.POPUP_TYPE.TEXT, '', { wide: true, allowVerticalScrolling: true });
}

// ---------------------------------------------------------------------------
// Settings drawer, wand menu, import / export
// ---------------------------------------------------------------------------

function exportNotes() {
    const s = settings();
    const data = { format: 'better-authors-note', version: 1, global: s.global, library: s.library };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: 'better-authors-notes.json' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importNotes(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        toastr.error('That file is over 5 MB, which is too big for a notes export.', 'Better Author\'s Note');
        return;
    }
    let data;
    try {
        data = JSON.parse(await file.text());
    } catch {
        toastr.error('That file isn\'t valid JSON.', 'Better Author\'s Note');
        return;
    }
    if (data?.format !== 'better-authors-note') {
        toastr.error('That file isn\'t a Better Author\'s Note export.', 'Better Author\'s Note');
        return;
    }
    const s = settings();
    let added = 0;
    for (const scope of ['global', 'library']) {
        if (!Array.isArray(data[scope])) continue;
        const existing = new Set(s[scope].map(n => n.id));
        for (const raw of data[scope]) {
            const note = normalizeNote(raw);
            if (existing.has(note.id)) note.id = ctx().uuidv4();
            s[scope].push(note);
            added++;
        }
    }
    ctx().saveSettingsDebounced();
    applyInjections();
    ui.refresh();
    toastr.success(`Imported ${added} note${added === 1 ? '' : 's'}. Existing notes were kept.`, 'Better Author\'s Note');
}

function addSettingsDrawer() {
    const s = settings();
    const fileInput = h('input', {
        type: 'file', accept: '.json,application/json', hidden: true,
        onchange: async e => { await importNotes(e.target.files?.[0]); e.target.value = ''; },
    });
    const drawer = h('div', { class: 'inline-drawer ban-settings' },
        h('div', { class: 'inline-drawer-toggle inline-drawer-header' },
            h('b', { text: 'Better Author\'s Note' }),
            h('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        h('div', { class: 'inline-drawer-content' },
            h('label', { class: 'checkbox_label' },
                h('input', {
                    type: 'checkbox', checked: s.enabled,
                    onchange: e => { settings().enabled = e.target.checked; ctx().saveSettingsDebounced(); applyInjections(); ui.refresh(); },
                }),
                h('span', { text: 'Send notes to the AI' })),
            h('label', { class: 'checkbox_label' },
                h('input', {
                    type: 'checkbox', checked: s.replaceBuiltIn,
                    onchange: e => { settings().replaceBuiltIn = e.target.checked; ctx().saveSettingsDebounced(); applyMenuReplacement(); ui.refresh(); },
                }),
                h('span', { text: 'Open this instead of the built-in Author\'s Note (bottom-left menu)' })),
            h('div', { class: 'ban-settings-buttons' },
                h('button', { class: 'menu_button', onclick: () => ui.open() }, icon('fa-feather-pointed'), ' Open notes'),
                h('button', { class: 'menu_button', title: 'Download your global and library notes', onclick: exportNotes }, icon('fa-file-export'), ' Export'),
                h('button', { class: 'menu_button', title: 'Add notes from an export file', onclick: () => fileInput.click() }, icon('fa-file-import'), ' Import'),
                fileInput),
            h('small', { text: 'Also in the wand menu, or type /ban. Card notes travel inside the character card. Chat notes are saved with the chat.' })));
    document.getElementById('extensions_settings2')?.append(drawer);
}

// The built-in Author's Note entry in the options menu (bottom left).
// It has two jQuery click handlers bound at startup, so instead of fighting them we hide it
// and show our own copy in its place. The original stays usable through openBuiltInNote().
const BUILT_IN_ID = 'option_toggle_AN';
const REPLACEMENT_ID = 'ban_option_toggle_AN';

function applyMenuReplacement() {
    const original = document.getElementById(BUILT_IN_ID);
    if (!original) return;
    let replacement = document.getElementById(REPLACEMENT_ID);
    if (settings().replaceBuiltIn) {
        if (!replacement) {
            replacement = original.cloneNode(true);
            replacement.id = REPLACEMENT_ID;
            replacement.title = 'Better Author\'s Note';
            replacement.addEventListener('click', () => {
                $('#options').hide();
                ui.open(hasChat() ? 'active' : 'global');
            });
            original.after(replacement);
        }
        original.style.display = 'none';
        replacement.style.display = '';
    } else {
        replacement?.remove();
        original.style.display = '';
    }
}

function openBuiltInNote() {
    document.getElementById(BUILT_IN_ID)?.click();
}

function addWandButton() {
    const item = h('div', { id: 'ban_wand_button', class: 'list-group-item flex-container flexGap5', title: 'Open Better Author\'s Note', onclick: () => ui.open() },
        h('div', { class: 'fa-solid fa-feather-pointed extensionsMenuExtensionButton' }),
        h('span', { text: 'Better Author\'s Note' }));
    document.getElementById('extensionsMenu')?.append(item);
}

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

function findInContext(query) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return null;
    const items = [...applicableNotes(), ...settings().library.map(note => ({ scope: 'library', note }))];
    return items.find(x => x.note.id === q) ?? items.find(x => noteTitle(x.note).toLowerCase() === q) ?? null;
}

function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, SlashCommandNamedArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser || !SlashCommand) return;

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ban',
        callback: async (args) => { ui.open(Object.hasOwn(VIEWS, args.view) ? args.view : undefined); return ''; },
        namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'view', description: 'which list to open', typeList: [ARGUMENT_TYPE.STRING], enumList: Object.keys(VIEWS),
        })],
        helpString: 'Opens Better Author\'s Note.',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ban-add',
        callback: async (args, text) => {
            const scope = args.scope || 'chat';
            if (!Object.hasOwn(SCOPES, scope) && scope !== 'library') throw new Error(`Unknown scope "${scope}".`);
            if (!scopeAvailable(scope)) throw new Error(unavailableReason(scope));
            const note = addNote(scope, {
                title: args.title, text: String(text ?? ''), position: args.position, depth: args.depth,
                role: args.role, interval: args.interval, limit: args.limit,
            });
            ui.refresh();
            return note?.id ?? '';
        },
        returns: 'the new note\'s id',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'scope', description: 'where the note applies', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'chat', enumList: [...SCOPE_ORDER, 'library'] }),
            SlashCommandNamedArgument.fromProps({ name: 'title', description: 'note title', typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'limit', description: 'stop after this many AI replies (0 = no limit)', typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '0' }),
            SlashCommandNamedArgument.fromProps({ name: 'interval', description: 'insert every N user messages', typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '1' }),
            SlashCommandNamedArgument.fromProps({ name: 'position', description: 'placement', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'chat', enumList: Object.keys(POSITIONS) }),
            SlashCommandNamedArgument.fromProps({ name: 'depth', description: 'depth for in-chat placement', typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '4' }),
            SlashCommandNamedArgument.fromProps({ name: 'role', description: 'role for in-chat placement', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'system', enumList: Object.keys(ROLES) }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'note text', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: 'Adds a note. Example: <code>/ban-add scope=chat limit=3 title="Rain" It starts raining heavily.</code>',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ban-toggle',
        callback: async (args, query) => {
            const found = findInContext(query);
            if (!found || found.scope === 'library') throw new Error(`No note called "${query}" applies here.`);
            const state = String(args.state ?? 'toggle').toLowerCase();
            found.note.enabled = state === 'on' ? true : state === 'off' ? false : !found.note.enabled;
            saveScope(found.scope);
            applyInjections();
            ui.refresh();
            return String(found.note.enabled);
        },
        returns: 'true if the note is now on',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'state', description: 'on, off or toggle', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'toggle', enumList: ['on', 'off', 'toggle'] })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'note title or id', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: 'Turns a note on or off by its title.',
    }));
}

// ---------------------------------------------------------------------------
// Start up
// ---------------------------------------------------------------------------

function onChatChanged() {
    pendingUse = null;
    cleanAll();
    applyInjections();
    ui.selected = null;
    ui.refresh();
}

function init() {
    settings();
    cleanAll();
    addSettingsDrawer();
    addWandButton();
    applyMenuReplacement();
    registerCommands();
    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(eventTypes.MESSAGE_DELETED, () => { applyInjections(); ui.refresh(); });
    eventSource.on(eventTypes.MESSAGE_SENT, () => ui.refresh());
    applyInjections();
}

jQuery(() => {
    try {
        init();
    } catch (err) {
        console.error('[Better Author\'s Note] Failed to start', err);
    }
});
