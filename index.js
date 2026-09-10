/**
 * ⚔️ Kesatria Penghubung Baja Hitam v3.0.3
 * Local-first SillyTavern Command Center with optional Hermes/OpenClaw bridge.
 */

import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    generateQuietPrompt,
    saveChat,
    reloadCurrentChat,
} from '../../../../script.js';

import { extension_settings, getContext } from '../../../extensions.js';
import { ActionRegistry } from './src/core/action-registry.js';
import { ActionQueue } from './src/core/action-queue.js';
import { StateStore } from './src/core/state-store.js';
import { BridgeClient } from './src/adapters/bridge-client.js';
import { SillyTavernAdapter } from './src/adapters/sillytavern-adapter.js';
import { ProviderRegistry } from './src/core/providers/registry.js';
import { StepEvents } from './src/core/step-events.js';
import { PermissionQueue } from './src/core/permission-queue.js';
import { AuditLog } from './src/core/audit-log.js';
import { mountWorkspace } from './src/ui/workspace.js';
import { AgentRunner } from './src/agent/runner.js';

const EXTENSION_KEY = 'kesatria';
const EXTENSION_NAME = 'kesatria-penghubung-baja-hitam';
const VERSION = '4.0.0-beta.1';
const ROOT_PATH = `scripts/extensions/third-party/${EXTENSION_NAME}`;
const MAX_ACTIVITY = 200;

function createSessionId() {
    if (globalThis.crypto?.randomUUID) return `session-${globalThis.crypto.randomUUID()}`;
    return `session-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

const defaultSettings = {
    schemaVersion: 5,
    enabled: false,
    mode: 'hybrid',
    bridgeUrl: '',
    bridgeUrlLocal: '',
    bridgeUrlRemote: '',
    authToken: '',
    sessionId: createSessionId(),
    autoConnect: false,
    pollingInterval: 2000,
    debugMode: false,
    reducedMotion: false,
    launcherPosition: null,
    permissions: {
        'system.read': true,
        'chat.read': true,
        'character.read': true,
        'chat.write': true,
        'generation.run': true,
        'generation.stop': true,
        'system.save': true,
        'character.write': false,
    },
    providers: [],
    activeProviderId: null,
    actionScopes: {},
    approvalTimeoutMs: 600000,
};

const runtime = new StateStore({
    bridge: {
        status: 'offline',
        latency: null,
        lastError: '',
        connectedAt: null,
        pollCount: 0,
    },
    activity: [],
    queue: { active: null, pending: [], history: [] },
    activeTab: 'overview',
});

let registry;
let queue;
let bridge;
let sillyTavern;
let providerRegistry;
let stepEvents;
let agentRunner;
let permissionQueue;
let auditLog;
let pendingDialogAction = null;
let initializePromise = null;
let interfaceObserver = null;
const processedRemoteRequests = new Map();
const approvalForwarded = new Map();

function settings() {
    return extension_settings[EXTENSION_KEY];
}

function migrateSettings() {
    const current = extension_settings[EXTENSION_KEY] || {};
    const migrated = {
        ...defaultSettings,
        ...current,
        permissions: {
            ...defaultSettings.permissions,
            ...(current.permissions || {}),
        },
    };

    if (!migrated.sessionId) migrated.sessionId = createSessionId();
    if (!['local', 'bridge', 'hybrid'].includes(migrated.mode)) migrated.mode = 'hybrid';
    // Fase 5.5: legacy bridgeUrl dipindah ke slot remote supaya tetap jadi cadangan.
    if (migrated.bridgeUrl && !migrated.bridgeUrlRemote && !migrated.bridgeUrlLocal) {
        const legacy = String(migrated.bridgeUrl).trim();
        if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(legacy)) {
            migrated.bridgeUrlRemote = legacy;
        } else {
            migrated.bridgeUrlLocal = legacy;
        }
    }
    for (const [requestId, record] of Object.entries(migrated.remoteInFlight || {})) {
        migrated.remoteResults ||= {};
        migrated.remoteResults[requestId] = { type: 'action_response', protocol: 'kesatria/4', request_id: requestId, session_id: record.sessionId, action: record.action, status: 'error', message: 'Extension reloaded during action; inspect chat before starting a new job', data: null };
    }
    migrated.remoteInFlight = {};
    migrated.schemaVersion = 5;
    extension_settings[EXTENSION_KEY] = migrated;
    saveSettingsDebounced();
}

function saveSettings() {
    saveSettingsDebounced();
}

function debug(...args) {
    if (settings()?.debugMode) console.debug('[⚔️ Kesatria v3]', ...args);
}

function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = String(value ?? '');
    return div.innerHTML;
}

function truncate(value, max = 100) {
    const text = String(value ?? '');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatTime(timestamp = Date.now()) {
    return new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

function log(type, message, details = null) {
    const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type,
        message,
        details,
        timestamp: Date.now(),
    };

    runtime.update(state => ({
        activity: [entry, ...state.activity].slice(0, MAX_ACTIVITY),
    }));

    if (type === 'error') console.error('[Kesatria]', message, details || '');
    else debug(message, details || '');
}

function capabilities() {
    return registry
        ? registry.list({ source: 'remote' }).map(action => action.id)
        : [];
}

function permissionAllowed(permission, { source, action }) {
    if (action && settings().actionScopes?.[action.id] === 'never') return false;
    if (source === 'local') return settings().mode !== 'bridge' && (!permission || settings().permissions?.[permission] !== false);
    if (!settings().enabled || settings().mode === 'local') return false;
    if (!permission) return true;
    return settings().permissions?.[permission] !== false;
}

/**
 * High-risk actions must pass the approval gate before executing.
 * Scope per action: 'always-allow' bypasses, 'never' blocks, everything else queues.
 */
async function approvalGate(action, payload, source, execution = {}) {
    execution.signal?.throwIfAborted();
    if (action?.risk !== 'high') return;

    const scope = permissionQueue.evaluateScope(action.id, settings().actionScopes || {});
    if (scope === 'allow') {
        log('info', `Approval bypassed by scope (always-allow): ${action.id}`);
        return;
    }
    if (scope === 'deny') {
        throw new Error(`Blocked by scope (never): ${action.id}`);
    }

    log('info', `Approval required: ${action.id}`, { source });
    const decision = await permissionQueue.request({
        actionId: action.id,
        title: action.title,
        reason: action.description,
        payload: approvalPayload(payload),
        signal: execution.signal,
        deadline: execution.deadline,
        source,
    });

    if (bridge?.running) void bridge.fetchJson('/approval/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: decision.request?.id, status: decision.status }) }).catch(() => {});
    if (!decision.granted) {
        throw new Error(`Permission request ${decision.status}: ${decision.reason}`);
    }
    execution.signal?.throwIfAborted();
    log('success', `Approved: ${action.id} (${decision.status})`);
}

function approvalPayload(payload) {
    if (payload === null || payload === undefined) return null;
    const text = JSON.stringify(payload);
    if (text.length > 128000) throw new Error('Payload terlalu besar untuk ditinjau; pecah aksi menjadi lebih kecil');
    return JSON.parse(text);
}

function registerActions() {
    registry = new ActionRegistry({
        permissionResolver: permissionAllowed,
        contextProvider: ({ execution, payload }) => {
            if (payload.targetChatId && payload.targetChatId !== getContext().chatId) throw new Error('Target chat berubah');
            return { signal: execution.signal };
        },
        beforeExecute: ({ action, payload, source, execution }) => approvalGate(action, payload, source, execution),
    });

    const actions = [
        {
            id: 'system.status',
            title: 'System Status',
            description: 'Read the active chat, character, generation, and bridge state.',
            category: 'System',
            icon: '◉',
            permission: 'system.read',
            execute: () => ({
                extension: { name: EXTENSION_NAME, version: VERSION, mode: settings().mode },
                sillyTavern: sillyTavern.getStatus(),
                bridge: runtime.get().bridge,
                queue: {
                    active: Boolean(runtime.get().queue.active),
                    pending: runtime.get().queue.pending.length,
                },
            }),
        },
        {
            id: 'character.info',
            title: 'Character Snapshot',
            description: 'Read the active character, user persona, and current chat metadata.',
            category: 'Character',
            icon: '👤',
            permission: 'character.read',
            execute: () => sillyTavern.getCharacterInfo(),
        },
        {
            id: 'chat.history',
            title: 'Read Chat History',
            description: 'Return a paginated slice of the current SillyTavern chat.',
            category: 'Chat',
            icon: '📖',
            permission: 'chat.read',
            execute: payload => sillyTavern.getChatHistory(payload),
        },
        {
            id: 'chat.last_response',
            title: 'Last AI Response',
            description: 'Read the most recent assistant or character response.',
            category: 'Chat',
            icon: '💬',
            permission: 'chat.read',
            execute: () => ({ message: sillyTavern.lastAssistantMessage() }),
        },
        {
            id: 'chat.send_as_user',
            title: 'Send as User',
            description: 'Send a message directly through the SillyTavern composer and wait for the reply.',
            category: 'Chat',
            icon: '➤',
            permission: 'chat.write',
            risk: 'medium',
            input: { field: 'message', label: 'Message', placeholder: 'Write a message as the user…' },
            execute: (payload, context) => sillyTavern.sendAsUser(
                payload.message || payload.text,
                { waitForReply: payload.waitForReply !== false, signal: context.signal },
            ),
        },
        {
            id: 'chat.send_as_character',
            title: 'Send as Character',
            description: 'Write directly into the chat as the active character (or a named group member) and verify the render.',
            category: 'Chat',
            icon: '🎭',
            permission: 'chat.write',
            risk: 'high',
            input: { field: 'message', label: 'Message', placeholder: 'Write what the character says or does…' },
            execute: async (payload, context) => {
                const content = payload.message || payload.text || payload.content;
                const result = await sillyTavern.sendAsCharacter(content, {
                    characterName: payload.characterName || payload.character || null,
                });
                const verified = await sillyTavern.verifyMessage(content, { timeoutMs: payload.verifyTimeoutMs || 5000 });
                return { ...result, verified };
            },
        },
        {
            id: 'chat.send_as_narrator',
            title: 'Send as Narrator',
            description: 'Write a system/narrator message directly into the chat and verify the render.',
            category: 'Chat',
            icon: '📜',
            permission: 'chat.write',
            risk: 'high',
            input: { field: 'message', label: 'Narration', placeholder: 'Describe the scene, an event, a transition…' },
            execute: async (payload, context) => {
                const content = payload.message || payload.text || payload.content;
                const result = await sillyTavern.sendAsNarrator(content);
                const verified = await sillyTavern.verifyMessage(content, { timeoutMs: payload.verifyTimeoutMs || 5000 });
                return { ...result, verified };
            },
        },
        {
            id: 'lorebook.read',
            title: 'Read Lorebooks',
            description: 'Read active world info books: chat lorebook, character lorebook, and globally activated ones.',
            category: 'Lore',
            icon: '📚',
            permission: 'chat.read',
            execute: () => sillyTavern.readWorldInfo(),
        },
        {
            id: 'lorebook.search',
            title: 'Search Lorebooks',
            description: 'Search all active world info books for a keyword.',
            category: 'Lore',
            icon: '🔍',
            permission: 'chat.read',
            input: { field: 'keyword', label: 'Keyword', placeholder: 'e.g. dragon, capital city, rival…' },
            execute: payload => sillyTavern.searchWorldInfo(payload.keyword || payload.query || payload.message, { limit: payload.limit }),
        },
        {
            id: 'preset.read',
            title: 'Read Preset',
            description: 'Read active sampler settings and the current model for chat completion or text completion APIs.',
            category: 'Generation',
            icon: '🎛',
            permission: 'system.read',
            execute: () => sillyTavern.getPresetSettings(),
        },
        {
            id: 'preset.apply',
            title: 'Apply Preset Patch',
            description: 'Modify active sampler settings (temperature, top_p, top_k, max_tokens, penalties). Whitelisted keys only.',
            category: 'Generation',
            icon: '🧪',
            permission: 'generation.run',
            risk: 'high',
            execute: payload => sillyTavern.applyPresetSettings(
                payload.patch || payload.settings || (() => { const { message, text, content, ...rest } = payload; return rest; })(),
            ),
        },
        {
            id: 'group.info',
            title: 'Group Members',
            description: 'Read members of the active group chat: names, avatars, muted state, and generation mode.',
            category: 'Character',
            icon: '👥',
            permission: 'character.read',
            execute: () => sillyTavern.getGroupInfo(),
        },
        {
            id: 'chat_metadata.read',
            title: 'Read Chat Metadata',
            description: "Read author's note, chat lorebook, and other chat-level metadata.",
            category: 'Chat',
            icon: '🏷',
            permission: 'chat.read',
            execute: () => sillyTavern.getChatMetadata(),
        },
        {
            id: 'character.create',
            title: 'Create Character',
            description: 'Create a new character card in SillyTavern. High risk — guarded by permission scope.',
            category: 'Character',
            icon: '✨',
            permission: 'character.write',
            risk: 'high',
            execute: payload => sillyTavern.createCharacter(payload.character || payload),
        },
        {
            id: 'generation.quiet',
            title: 'Quiet Generate',
            description: 'Generate text with a custom prompt without posting it into the chat.',
            category: 'Generation',
            icon: '✦',
            permission: 'generation.run',
            input: { field: 'prompt', label: 'Prompt', placeholder: 'Enter a private generation prompt…' },
            execute: (payload, context) => sillyTavern.generateQuiet(payload.prompt || payload.message, { signal: context.signal }),
        },
        {
            id: 'generation.continue',
            title: 'Continue Response',
            description: 'Trigger SillyTavern’s native continue-generation control.',
            category: 'Generation',
            icon: '⏩',
            permission: 'generation.run',
            execute: (_payload, context) => sillyTavern.continueGeneration({ signal: context.signal }),
        },
        {
            id: 'generation.regenerate',
            title: 'Regenerate Response',
            description: 'Trigger SillyTavern’s native regenerate control.',
            category: 'Generation',
            icon: '↻',
            permission: 'generation.run',
            risk: 'high',
            execute: (_payload, context) => sillyTavern.regenerate({ signal: context.signal }),
        },
        {
            id: 'generation.stop',
            title: 'Stop Generation',
            description: 'Stop an active SillyTavern generation.',
            category: 'Generation',
            icon: '■',
            permission: 'generation.stop',
            execute: () => sillyTavern.stopGeneration(),
        },
        {
            id: 'chat.save',
            title: 'Save Current Chat',
            description: 'Force SillyTavern to persist the current chat.',
            category: 'System',
            icon: '💾',
            permission: 'system.save',
            execute: () => sillyTavern.save(),
        },
        {
            id: 'chat.reload',
            title: 'Reload Current Chat',
            description: 'Reload the active conversation from SillyTavern storage.',
            category: 'System',
            icon: '⟳',
            permission: 'system.save',
            risk: 'high',
            sources: ['local'],
            execute: () => sillyTavern.reload(),
        },
    ];

    actions.forEach(action => registry.register(action));
}

function createQueue() {
    queue = new ActionQueue(registry, { maxHistory: 100, defaultTimeout: 120000 });
    queue.subscribe(snapshot => {
        runtime.update({ queue: snapshot });
        renderQueue(snapshot);
        renderOverview();
    });
}

const legacyActionMap = {
    send_message: 'chat.send_as_user',
    get_chat_history: 'chat.history',
    get_character_info: 'character.info',
    get_chat_list: 'system.status',
    get_last_response: 'chat.last_response',
    generate: 'generation.quiet',
    continue: 'generation.continue',
    regenerate: 'generation.regenerate',
    stop_generation: 'generation.stop',
    save_chat: 'chat.save',
    get_status: 'system.status',
};

function pruneProcessedRequests() {
    const cutoff = Date.now() - (10 * 60 * 1000);
    for (const [id, timestamp] of processedRemoteRequests.entries()) {
        if (timestamp < cutoff) processedRemoteRequests.delete(id);
    }
}

async function handleRemoteRequest(request) {
    const requestId = request.request_id || request.id || `remote-${Date.now()}`;
    pruneProcessedRequests();

    if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(requestId) || ['__proto__','constructor','prototype'].includes(requestId)) throw new Error('Invalid request ID');
    const cached = settings().remoteResults?.[requestId];
    if (cached) { await bridge.sendResponse(cached); return; }
    if (processedRemoteRequests.has(requestId)) throw new Error('Request pending reconciliation');
    processedRemoteRequests.set(requestId, Date.now());

    const actionId = legacyActionMap[request.action] || request.action;
    settings().remoteInFlight ||= {};
    settings().remoteInFlight[requestId] = { sessionId: settings().sessionId, action: actionId };
    saveSettings();
    log('remote', `Remote request: ${actionId}`, { requestId });

    try {
        const result = actionId === 'generation.stop'
            ? await registry.execute(actionId, request.payload || {}, { source: 'remote' })
            : await queue.enqueue({
            actionId,
            payload: request.payload || {},
            source: 'remote',
            requestId,
            timeoutMs: request.timeout_ms,
            deadline: request.deadline,
        });

        await returnRemoteResponse({
            type: 'action_response',
            protocol: 'kesatria/4',
            request_id: requestId,
            session_id: settings().sessionId,
            action: actionId,
            status: 'success',
            data: result,
        });
        log('success', `Remote action completed: ${actionId}`);
    } catch (error) {
        try {
            await returnRemoteResponse({
                type: 'action_response',
                protocol: 'kesatria/4',
                request_id: requestId,
                session_id: settings().sessionId,
                action: actionId,
                status: 'error',
                message: error.message,
                data: null,
            });
        } catch (responseError) {
            log('error', `Could not return remote error: ${responseError.message}`);
        }
        log('error', `Remote action failed: ${actionId}`, error.message);
        if (settings().remoteResults?.[requestId]) await bridge.sendResponse(settings().remoteResults[requestId]);
    }
}

async function returnRemoteResponse(response) {
    delete settings().remoteInFlight?.[response.request_id];
    const cache = settings().remoteResults ||= {};
    // Persist outcome before network delivery; retries return it without re-executing the action.
    if (!cache[response.request_id]) cache[response.request_id] = response;
    while (Object.keys(cache).length > 200) delete cache[Object.keys(cache)[0]];
    saveSettings();
    await bridge.sendResponse(cache[response.request_id]);
}

function createBridge() {
    bridge = new BridgeClient({
        getSettings: () => ({ ...settings(), capabilities: capabilities(), chatId: getContext().chatId, character: getContext().name2 }),
        onRequest: handleRemoteRequest,
        onEvent: handleBridgeEvent,
        onState: bridgeState => {
            runtime.update({ bridge: bridgeState });
            renderBridgeState(bridgeState);
            if (bridgeState.status === 'error' || bridgeState.status === 'offline') approvalForwarded.clear();
            if (bridgeState.status === 'connected') for (const pending of permissionQueue?.listPending() || []) {
                if (!approvalForwarded.has(pending.id)) { approvalForwarded.set(pending.id, true); void forwardApprovalToBridge(pending); }
            }
            renderOverview();
        },
        logger: (type, message) => log(type, message),
    });
}

function trimBridgeUrl(url = '') {
    return String(url || '').trim().replace(/\/+$/, '');
}

function handleBridgeEvent(event) {
    if (event?.type === 'generation_stop') { if (permissionAllowed('generation.stop', { source: 'remote' })) return sillyTavern.stopGeneration(); return; }
    if (event?.type === 'action_cancel') { queue.cancel(event.requestId); return; }
    if (event?.type !== 'approval_decision') return;
    const requestId = event.requestId;
    if (!requestId) return;
    if (permissionQueue?.decide(requestId, event.status, event.decidedBy || 'bridge')) {
        log(event.status === 'approved' ? 'success' : 'warning',
            `Approval ${event.status} via ${event.decidedBy || 'bridge'}: ${requestId}`);
    }
}

/**
 * Fase 5 — forward permission request baru ke bridge server.
 * Bridge meneruskan ke Telegram / CLI. Keputusan balik via /poll event.
 */
async function forwardApprovalToBridge(request) {
    if (!bridge?.endpoints().length || settings().mode === 'local') return;
    try {
        const { data } = await bridge.fetchJson('/approval/request', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...request, requestId: request.id, session_id: settings().sessionId }),
        });
        if (!data.ok) throw new Error(data.error);
    } catch (error) {
        approvalForwarded.delete(request.id);
        log('warning', `Approval lokal tersedia; forward gagal: ${error.message}`);
    }
}

async function loadInterface() {
    if (!document.getElementById('kesatria-v3-root')) {
        const html = await $.get(`${ROOT_PATH}/html/settings.html`);
        document.body.insertAdjacentHTML('beforeend', html);
    }
    ensureInterfaceMounted();
}

function ensureInterfaceMounted() {
    const root = document.getElementById('kesatria-v3-root');
    if (root && root.parentElement !== document.body) {
        document.body.appendChild(root);
    }

    const launcher = document.getElementById('kesatria-launcher');
    if (launcher) {
        launcher.style.removeProperty('display');
        launcher.style.removeProperty('visibility');
        launcher.style.removeProperty('opacity');
        launcher.style.removeProperty('pointer-events');
        launcher.style.removeProperty('z-index');
    }

    ensureNativeMobileLauncher();

    const settingsContainer = document.getElementById('extensions_settings');
    if (settingsContainer && !document.getElementById('kesatria-extension-entry')) {
        settingsContainer.insertAdjacentHTML('beforeend', `
            <div id="kesatria-extension-entry" class="kesatria-extension-entry">
                <div>
                    <strong>⚔️ Kesatria Command Center</strong>
                    <small>v${VERSION} · Local-first SillyTavern control</small>
                </div>
                <button id="kesatria-extension-open" type="button" class="menu_button" data-kesatria-open>Open</button>
            </div>
        `);
    }

    bindDirectOpenControls();
}

function observeSillyTavernInterface() {
    if (interfaceObserver) return;
    interfaceObserver = new MutationObserver(() => {
        // SillyTavern may rebuild mobile drawers and their settings contents.
        // Re-add the entry and keep the portal outside the drawer tree.
        ensureInterfaceMounted();
    });
    interfaceObserver.observe(document.body, { childList: true, subtree: true });
}

function setTab(tabName) {
    runtime.update({ activeTab: tabName });
    document.querySelectorAll('[data-kesatria-tab]').forEach(button => {
        button.classList.toggle('is-active', button.dataset.kesatriaTab === tabName);
    });
    document.querySelectorAll('[data-kesatria-page]').forEach(page => {
        page.classList.toggle('is-active', page.dataset.kesatriaPage === tabName);
    });
}

function openApp() {
    ensureInterfaceMounted();
    const overlay = document.getElementById('kesatria-modal-overlay');
    if (!overlay) {
        console.error('[Kesatria] Command Center dialog is missing');
        return;
    }

    try {
        if (overlay instanceof HTMLDialogElement && !overlay.open) {
            overlay.showModal();
        } else if (!(overlay instanceof HTMLDialogElement)) {
            overlay.setAttribute('open', '');
        }
    } catch (error) {
        console.error('[Kesatria] Could not open native dialog', error);
        overlay.setAttribute('open', '');
    }

    overlay.classList.add('is-open');
    document.documentElement.classList.add('kesatria-modal-open');
    document.body.classList.add('kesatria-modal-open');
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    refreshContextDisplay();
    renderOverview();
}

function closeApp() {
    const overlay = document.getElementById('kesatria-modal-overlay');
    if (!overlay) return;

    overlay.classList.remove('is-open');
    if (overlay instanceof HTMLDialogElement && overlay.open) {
        overlay.close();
    } else {
        overlay.removeAttribute('open');
    }
    document.documentElement.classList.remove('kesatria-modal-open');
    document.body.classList.remove('kesatria-modal-open');
}

function actionResultLabel(result) {
    if (result?.reply?.content) return truncate(result.reply.content, 120);
    if (result?.response) return truncate(result.response, 120);
    if (result?.messages) return `${result.messages.length} messages returned`;
    return 'Action completed';
}

async function runLocalAction(actionId, payload = {}) {
    const action = registry.get(actionId);
    if (!action) return;

    log('local', `Local action queued: ${action.title}`);
    try {
        const result = actionId === 'generation.stop'
            ? await registry.execute(actionId, payload, { source: 'local' })
            : await queue.enqueue({ actionId, payload, source: 'local' });
        log('success', `${action.title}: ${actionResultLabel(result)}`, result);
        showResult(action.title, result);
    } catch (error) {
        log('error', `${action.title} failed: ${error.message}`);
        showToast(error.message, 'error');
    }
}

function openCommandDialog(action) {
    pendingDialogAction = action;
    const dialog = document.getElementById('kesatria-command-dialog');
    const title = document.getElementById('kesatria-dialog-title');
    const label = document.getElementById('kesatria-dialog-label');
    const input = document.getElementById('kesatria-dialog-input');
    if (!dialog || !input) return;

    title.textContent = action.title;
    label.textContent = action.input.label;
    input.placeholder = action.input.placeholder || '';
    input.value = '';
    dialog.classList.add('is-open');
    dialog.setAttribute('aria-hidden', 'false');
    setTimeout(() => input.focus(), 50);
}

function closeCommandDialog() {
    document.getElementById('kesatria-command-dialog')?.classList.remove('is-open');
    document.getElementById('kesatria-command-dialog')?.setAttribute('aria-hidden', 'true');
    pendingDialogAction = null;
}

function showResult(title, result) {
    const panel = document.getElementById('kesatria-result-panel');
    const titleNode = document.getElementById('kesatria-result-title');
    const content = document.getElementById('kesatria-result-content');
    if (!panel || !content) return;
    titleNode.textContent = title;
    content.textContent = JSON.stringify(result, null, 2);
    panel.classList.add('is-open');
}

function closeResult() {
    document.getElementById('kesatria-result-panel')?.classList.remove('is-open');
}

function showToast(message, type = 'info') {
    const host = document.getElementById('kesatria-toast-host');
    if (!host) return;
    const toast = document.createElement('div');
    toast.className = `kesatria-toast is-${type}`;
    toast.textContent = message;
    host.append(toast);
    setTimeout(() => toast.classList.add('is-visible'), 10);
    setTimeout(() => {
        toast.classList.remove('is-visible');
        setTimeout(() => toast.remove(), 250);
    }, 3500);
}

function renderActions(filter = '') {
    const container = document.getElementById('kesatria-command-list');
    if (!container) return;

    const normalizedFilter = filter.trim().toLowerCase();
    const actions = registry.list({ source: 'local' }).filter(action => {
        const haystack = `${action.title} ${action.description} ${action.id} ${action.category}`.toLowerCase();
        return !normalizedFilter || haystack.includes(normalizedFilter);
    });

    container.innerHTML = actions.map(action => `
        <button type="button" class="kesatria-command-card" data-kesatria-action="${escapeHtml(action.id)}">
            <span class="kesatria-command-icon">${action.icon}</span>
            <span class="kesatria-command-copy">
                <strong>${escapeHtml(action.title)}</strong>
                <small>${escapeHtml(action.description)}</small>
                <code>${escapeHtml(action.id)}</code>
            </span>
            <span class="kesatria-command-arrow">›</span>
        </button>
    `).join('') || '<div class="kesatria-empty">No matching commands.</div>';
}

function renderQueue(snapshot = runtime.get().queue) {
    const container = document.getElementById('kesatria-queue-list');
    if (!container) return;

    const rows = [];
    if (snapshot.active) rows.push(snapshot.active);
    rows.push(...snapshot.pending);
    rows.push(...snapshot.history.slice(0, 30));

    container.innerHTML = rows.map(item => {
        const duration = item.startedAt && item.finishedAt ? `${((item.finishedAt - item.startedAt) / 1000).toFixed(1)}s` : '';
        const cancellable = ['queued', 'running'].includes(item.status);
        return `
            <div class="kesatria-queue-row is-${escapeHtml(item.status)}">
                <div class="kesatria-queue-state"><span></span>${escapeHtml(item.status)}</div>
                <div class="kesatria-queue-main">
                    <strong>${escapeHtml(item.actionTitle || item.actionId)}</strong>
                    <small>${escapeHtml(item.source)} · ${formatTime(item.createdAt)} ${duration ? `· ${duration}` : ''}</small>
                    ${item.error ? `<em>${escapeHtml(item.error)}</em>` : ''}
                </div>
                ${cancellable ? `<button type="button" class="kesatria-icon-button" data-kesatria-cancel="${escapeHtml(item.id)}" title="Cancel">✕</button>` : ''}
            </div>
        `;
    }).join('') || '<div class="kesatria-empty">The action queue is empty.</div>';
}

function renderActivity(activity = runtime.get().activity) {
    const container = document.getElementById('kesatria-activity-list');
    if (!container) return;
    container.innerHTML = activity.map(entry => `
        <div class="kesatria-activity-row is-${escapeHtml(entry.type)}">
            <span class="kesatria-activity-time">${formatTime(entry.timestamp)}</span>
            <span class="kesatria-activity-dot"></span>
            <span>${escapeHtml(entry.message)}</span>
        </div>
    `).join('') || '<div class="kesatria-empty">No activity yet.</div>';
}

function bridgeStatusLabel(status) {
    return ({
        offline: 'Offline',
        connecting: 'Connecting',
        connected: 'Connected',
        error: 'Connection Error',
    })[status] || status;
}

function renderBridgeState(bridgeState = runtime.get().bridge) {
    const statusNodes = document.querySelectorAll('[data-kesatria-bridge-status]');
    statusNodes.forEach(node => {
        node.textContent = bridgeStatusLabel(bridgeState.status);
        node.dataset.status = bridgeState.status;
    });

    document.querySelectorAll('[data-kesatria-latency]').forEach(node => {
        node.textContent = bridgeState.latency == null ? '-- ms' : `${bridgeState.latency} ms`;
    });

    const endpointNode = document.getElementById('kesatria-endpoint-active');
    if (endpointNode) {
        const url = bridgeState.activeEndpoint || '';
        if (url && bridgeState.status === 'connected') {
            const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(url);
            endpointNode.textContent = `${isLocal ? '🏠 Jalur lokal' : '☁️ Jalur remote'}: ${url}`;
            endpointNode.style.display = '';
        } else {
            endpointNode.textContent = '';
            endpointNode.style.display = 'none';
        }
    }

    const button = document.getElementById('kesatria-bridge-toggle');
    if (button) {
        button.textContent = settings().enabled ? 'Disconnect Bridge' : 'Connect Bridge';
        button.classList.toggle('is-danger', settings().enabled);
    }
}

function renderOverview() {
    const state = runtime.get();
    const context = sillyTavern?.getStatus?.() || {};
    const values = {
        'overview-mode': settings()?.mode || 'hybrid',
        'overview-character': context.character || 'No character',
        'overview-messages': String(context.messageCount ?? 0),
        'overview-queue': String((state.queue.pending?.length || 0) + (state.queue.active ? 1 : 0)),
        'overview-bridge': bridgeStatusLabel(state.bridge.status),
        'overview-latency': state.bridge.latency == null ? '-- ms' : `${state.bridge.latency} ms`,
    };

    Object.entries(values).forEach(([id, value]) => {
        const node = document.getElementById(`kesatria-${id}`);
        if (node) node.textContent = value;
    });
}

function refreshContextDisplay() {
    try {
        const info = sillyTavern.getCharacterInfo();
        const name = document.getElementById('kesatria-active-character');
        const meta = document.getElementById('kesatria-active-meta');
        const avatar = document.getElementById('kesatria-active-avatar');
        if (name) name.textContent = info.character.name;
        if (meta) meta.textContent = `${info.user.name} ↔ ${info.character.name} · ${info.chat.messageCount} messages`;
        if (avatar) {
            if (info.character.avatar) {
                avatar.innerHTML = `<img src="/characters/${encodeURIComponent(info.character.avatar)}" alt="">`;
            } else {
                avatar.textContent = '👤';
            }
        }
    } catch (error) {
        debug('Context display failed', error);
    }
}

function syncSettingsUI() {
    const current = settings();
    const fields = {
        'kesatria-bridge-url': current.bridgeUrl,
        'kesatria-bridge-url-local': current.bridgeUrlLocal,
        'kesatria-bridge-url-remote': current.bridgeUrlRemote,
        'kesatria-auth-token': current.authToken,
        'kesatria-session-id': current.sessionId,
        'kesatria-polling-interval': current.pollingInterval,
        'kesatria-mode': current.mode,
    };

    Object.entries(fields).forEach(([id, value]) => {
        const node = document.getElementById(id);
        if (node) node.value = value ?? '';
    });

    const checks = {
        'kesatria-auto-connect': current.autoConnect,
        'kesatria-debug-mode': current.debugMode,
        'kesatria-reduced-motion': current.reducedMotion,
    };
    Object.entries(checks).forEach(([id, checked]) => {
        const node = document.getElementById(id);
        if (node) node.checked = Boolean(checked);
    });

    document.querySelectorAll('[data-kesatria-permission]').forEach(input => {
        input.checked = current.permissions?.[input.dataset.kesatriaPermission] !== false;
    });

    document.documentElement.classList.toggle('kesatria-reduce-motion', Boolean(current.reducedMotion));
}

async function toggleBridge() {
    if (settings().enabled) {
        settings().enabled = false;
        bridge.stop();
        saveSettings();
        log('info', 'Bridge disconnected by user');
        renderBridgeState();
        return;
    }

    if (settings().mode === 'local') {
        showToast('Change mode to Hybrid or Bridge before connecting.', 'error');
        return;
    }

    settings().enabled = true;
    saveSettings();
    try {
        await bridge.start();
        log('info', 'Bridge connection started');
    } catch (error) {
        settings().enabled = false;
        saveSettings();
        bridge.stop();
        log('error', `Bridge start failed: ${error.message}`);
        showToast(error.message, 'error');
    }
    renderBridgeState();
}

async function testBridge() {
    const button = document.getElementById('kesatria-test-bridge');
    if (button) button.disabled = true;
    try {
        const result = await bridge.test();
        log('success', `Bridge health check passed (${result.latency}ms)`, result);
        showToast(`Bridge reachable in ${result.latency}ms`, 'success');
        showResult('Bridge Health', result);
    } catch (error) {
        log('error', `Bridge health check failed: ${error.message}`);
        showToast(error.message, 'error');
    } finally {
        if (button) button.disabled = false;
    }
}

function saveFormSettings() {
    const current = settings();
    current.bridgeUrl = document.getElementById('kesatria-bridge-url')?.value?.trim() || '';
    current.bridgeUrlLocal = document.getElementById('kesatria-bridge-url-local')?.value?.trim() || '';
    current.bridgeUrlRemote = document.getElementById('kesatria-bridge-url-remote')?.value?.trim() || '';
    current.authToken = document.getElementById('kesatria-auth-token')?.value || '';
    current.sessionId = document.getElementById('kesatria-session-id')?.value?.trim() || createSessionId();
    current.pollingInterval = Math.min(30000, Math.max(750, Number(document.getElementById('kesatria-polling-interval')?.value) || 2000));
    current.mode = document.getElementById('kesatria-mode')?.value || 'hybrid';
    current.autoConnect = Boolean(document.getElementById('kesatria-auto-connect')?.checked);
    current.debugMode = Boolean(document.getElementById('kesatria-debug-mode')?.checked);
    current.reducedMotion = Boolean(document.getElementById('kesatria-reduced-motion')?.checked);

    document.querySelectorAll('[data-kesatria-permission]').forEach(input => {
        current.permissions[input.dataset.kesatriaPermission] = input.checked;
    });

    saveSettings();
    document.documentElement.classList.toggle('kesatria-reduce-motion', current.reducedMotion);
    renderOverview();
    showToast('Settings saved', 'success');
    log('info', 'Settings updated');

    if (current.enabled) {
        bridge.stop({ silent: true });
        void bridge.start();
    }
}

function resetSession() {
    settings().sessionId = createSessionId();
    const input = document.getElementById('kesatria-session-id');
    if (input) input.value = settings().sessionId;
    saveSettings();
    showToast('New session ID generated', 'success');
}

function renderProviders() {
    const container = document.getElementById('kesatria-provider-list');
    if (!container) return;

    const providers = providerRegistry?.list() || [];

    container.innerHTML = providers.map(provider => `
        <article class="kesatria-provider-card ${provider.isDefault ? 'is-default' : ''}">
            <div class="kesatria-provider-header">
                <div>
                    <h4>${escapeHtml(provider.name)}</h4>
                    <small>${escapeHtml(provider.type)} ${provider.defaultModel ? `· ${escapeHtml(provider.defaultModel)}` : ''}</small>
                </div>
                ${provider.isDefault ? '<span class="kesatria-badge">DEFAULT</span>' : ''}
            </div>
            <div class="kesatria-provider-actions">
                <button type="button" class="kesatria-secondary-button" data-provider-test="${escapeHtml(provider.id)}">Test</button>
                ${!provider.isDefault ? `<button type="button" class="kesatria-secondary-button" data-provider-set-default="${escapeHtml(provider.id)}">Set default</button>` : ''}
                <button type="button" class="kesatria-icon-button is-danger" data-provider-delete="${escapeHtml(provider.id)}">✕</button>
            </div>
        </article>
    `).join('') || '<div class="kesatria-empty">No providers saved yet.</div>';

    container.querySelectorAll('[data-provider-test]').forEach(btn =>
        btn.addEventListener('click', () => testProvider(btn.dataset.providerTest))
    );
    container.querySelectorAll('[data-provider-set-default]').forEach(btn =>
        btn.addEventListener('click', () => setDefaultProvider(btn.dataset.providerSetDefault))
    );
    container.querySelectorAll('[data-provider-delete]').forEach(btn =>
        btn.addEventListener('click', () => deleteProvider(btn.dataset.providerDelete))
    );
}

let editingProviderId = null;

function showProviderForm() {
    editingProviderId = null;
    document.getElementById('kesatria-provider-form').style.display = 'block';
    document.getElementById('kesatria-provider-form-title').textContent = 'Add Provider';
    document.getElementById('kesatria-provider-type').value = 'openai-compat';
    document.getElementById('kesatria-provider-name').value = '';
    document.getElementById('kesatria-provider-baseurl').value = '';
    document.getElementById('kesatria-provider-apikey').value = '';
    document.getElementById('kesatria-provider-model').value = '';
    updateProviderFormFields();
}

function hideProviderForm() {
    document.getElementById('kesatria-provider-form').style.display = 'none';
    editingProviderId = null;
}

function updateProviderFormFields() {
    const type = document.getElementById('kesatria-provider-type').value;
    const baseUrlField = document.querySelector('[data-provider-field="baseUrl"]');
    const apiKeyField = document.querySelector('[data-provider-field="apiKey"]');
    const modelField = document.querySelector('[data-provider-field="defaultModel"]');

    if (type === 'sillytavern' || type === 'hermes-bridge') {
        baseUrlField.style.display = 'none';
        apiKeyField.style.display = 'none';
        modelField.style.display = 'none';
    } else {
        baseUrlField.style.display = '';
        apiKeyField.style.display = '';
        modelField.style.display = '';
    }
}

async function saveProviderForm() {
    const type = document.getElementById('kesatria-provider-type').value;
    const name = document.getElementById('kesatria-provider-name').value.trim();
    const baseUrl = document.getElementById('kesatria-provider-baseurl').value.trim();
    const apiKey = document.getElementById('kesatria-provider-apikey').value.trim();
    const defaultModel = document.getElementById('kesatria-provider-model').value.trim();

    if (!name) {
        showToast('Provider name is required', 'error');
        return;
    }

    try {
        if (editingProviderId) {
            providerRegistry.update(editingProviderId, { name, type, baseUrl, apiKey, defaultModel });
            showToast('Provider updated', 'success');
        } else {
            providerRegistry.add({ name, type, baseUrl, apiKey, defaultModel });
            showToast('Provider added', 'success');
        }
        hideProviderForm();
        renderProviders();
    } catch (error) {
        showToast(error.message, 'error');
    }
}

async function testProviderForm() {
    const type = document.getElementById('kesatria-provider-type').value;
    const baseUrl = document.getElementById('kesatria-provider-baseurl').value.trim();
    const apiKey = document.getElementById('kesatria-provider-apikey').value.trim();

    try {
        showToast('Testing connection…', 'info');
        const tempId = `temp-${Date.now()}`;
        providerRegistry.add({ id: tempId, name: 'Test', type, baseUrl, apiKey });
        const result = await providerRegistry.test(tempId);
        providerRegistry.remove(tempId);
        showToast(`Connected (${result.latency}ms)`, 'success');
        showResult('Provider Test', result);
    } catch (error) {
        showToast(`Test failed: ${error.message}`, 'error');
    }
}

async function testProvider(providerId) {
    try {
        showToast('Testing provider…', 'info');
        const result = await providerRegistry.test(providerId);
        showToast(`Connected (${result.latency}ms)`, 'success');
        showResult('Provider Test', result);
    } catch (error) {
        showToast(`Test failed: ${error.message}`, 'error');
    }
}

function setDefaultProvider(providerId) {
    try {
        providerRegistry.setActive(providerId);
        renderProviders();
        showToast('Default provider updated', 'success');
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function deleteProvider(providerId) {
    if (!confirm('Delete this provider?')) return;
    try {
        providerRegistry.remove(providerId);
        renderProviders();
        showToast('Provider deleted', 'success');
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function renderRuns() {
    const container = document.getElementById('kesatria-runs-list');
    if (!container) return;

    const runs = stepEvents?.listRuns({ limit: 50 }) || [];

    container.innerHTML = runs.map(run => `
        <article class="kesatria-run-card is-${escapeHtml(run.status)}">
            <div class="kesatria-run-header">
                <div>
                    <h4>${escapeHtml(run.label)}</h4>
                    <small>${formatTime(run.startedAt)} ${run.finishedAt ? `· ${((run.finishedAt - run.startedAt) / 1000).toFixed(1)}s` : '· running'}</small>
                </div>
                <span class="kesatria-run-status">${escapeHtml(run.status)}</span>
            </div>
            <div class="kesatria-run-steps">
                ${run.steps.map(step => `
                    <div class="kesatria-run-step is-${escapeHtml(step.status)}">
                        <span class="kesatria-step-icon">${step.status === 'done' ? '✓' : step.status === 'error' ? '✗' : '◌'}</span>
                        <div>
                            <strong>${escapeHtml(step.label)}</strong>
                            ${step.detail ? `<small>${escapeHtml(String(step.detail))}</small>` : ''}
                            ${step.error ? `<em>${escapeHtml(step.error)}</em>` : ''}
                        </div>
                    </div>
                `).join('')}
            </div>
            ${run.error ? `<div class="kesatria-run-error">${escapeHtml(run.error)}</div>` : ''}
        </article>
    `).join('') || '<div class="kesatria-empty">No runs yet.</div>';
}

function renderApprovals(snapshot = null) {
    const container = document.getElementById('kesatria-approvals-list');
    if (!container) return;
    const pending = snapshot?.requests || permissionQueue?.listPending() || [];

    container.innerHTML = pending.map(request => `
        <article class="kesatria-approval-card is-pending" data-request-id="${escapeHtml(request.id)}">
            <div class="kesatria-approval-header">
                <div>
                    <h4>${escapeHtml(request.title)}</h4>
                    <small>${escapeHtml(request.actionId)} · ${escapeHtml(request.source)} · ${formatTime(request.createdAt)}</small>
                </div>
                <span class="kesatria-run-status">pending</span>
            </div>
            ${request.reason ? `<p class="kesatria-approval-reason">${escapeHtml(request.reason)}</p>` : ''}
            ${request.payload ? `<pre class="kesatria-approval-payload">${escapeHtml(typeof request.payload === 'string' ? request.payload : JSON.stringify(request.payload, null, 2))}</pre>` : ''}
            <div class="kesatria-approval-actions">
                <button type="button" class="kesatria-primary-button" data-kesatria-approve="${escapeHtml(request.id)}">Approve</button>
                <button type="button" class="kesatria-secondary-button" data-kesatria-reject="${escapeHtml(request.id)}">Reject</button>
            </div>
        </article>
    `).join('') || '<div class="kesatria-empty">No pending approvals.</div>';

    const badge = document.getElementById('kesatria-approvals-badge');
    if (badge) {
        badge.textContent = pending.length ? String(pending.length) : '';
        badge.style.display = pending.length ? 'inline-flex' : 'none';
    }
}

function renderAudit() {
    const container = document.getElementById('kesatria-audit-list');
    if (!container) return;
    const entries = auditLog?.list({ limit: 100 }) || [];

    const icon = { 'permission.requested': '⏳', 'permission.approved': '✅', 'permission.rejected': '⛔', 'permission.expired': '⌛' };
    container.innerHTML = entries.map(entry => `
        <div class="kesatria-activity-entry is-${escapeHtml(entry.type.startsWith('permission.approved') ? 'success' : entry.type.includes('approved') ? 'success' : entry.type.includes('expired') ? 'warning' : 'info')}">
            <span class="kesatria-activity-icon">${icon[entry.type] || '•'}</span>
            <div class="kesatria-activity-copy">
                <strong>${escapeHtml(entry.title || entry.actionId || entry.type)}</strong>
                <small>${escapeHtml(entry.type.replace('permission.', ''))}${entry.decidedBy ? ` · by ${escapeHtml(entry.decidedBy)}` : ''} · ${formatTime(entry.at)}</small>
            </div>
        </div>
    `).join('') || '<div class="kesatria-empty">No audit entries yet.</div>';
}

function renderScopes() {
    const container = document.getElementById('kesatria-scope-list');
    if (!container) return;
    const highRisk = registry ? registry.list().filter(action => action.risk === 'high') : [];
    const scopes = settings().actionScopes || {};

    container.innerHTML = highRisk.map(action => {
        const value = scopes[action.id] || 'ask-every-time';
        return `
        <div class="kesatria-scope-row" data-scope-action="${escapeHtml(action.id)}">
            <div class="kesatria-activity-copy">
                <strong>${escapeHtml(action.title)}</strong>
                <small>${escapeHtml(action.id)}</small>
            </div>
            <select data-kesatria-scope="${escapeHtml(action.id)}">
                <option value="ask-every-time" ${value === 'ask-every-time' ? 'selected' : ''}>Ask every time</option>
                <option value="always-allow" ${value === 'always-allow' ? 'selected' : ''}>Always allow</option>
                <option value="never" ${value === 'never' ? 'selected' : ''}>Never</option>
            </select>
        </div>`;
    }).join('') || '<div class="kesatria-empty">No high-risk actions registered.</div>';

    container.querySelectorAll('[data-kesatria-scope]').forEach(select => {
        select.addEventListener('change', () => {
            settings().actionScopes = settings().actionScopes || {};
            settings().actionScopes[select.dataset.kesatriaScope] = select.value;
            saveSettings();
            showToast(`Scope saved: ${select.dataset.kesatriaScope} = ${select.value}`, 'success');
        });
    });
}

function setupLauncherDrag() {
    const launcher = document.getElementById('kesatria-launcher');
    if (!launcher) return;

    const saved = settings().launcherPosition;
    if (saved?.top != null && saved?.side) {
        launcher.style.top = `${Math.max(12, Math.min(window.innerHeight - 72, saved.top))}px`;
        launcher.style.bottom = 'auto';
        launcher.style[saved.side] = '18px';
        launcher.style[saved.side === 'left' ? 'right' : 'left'] = 'auto';
    }

    let start = null;
    let moved = false;

    launcher.addEventListener('pointerdown', event => {
        start = { x: event.clientX, y: event.clientY, rect: launcher.getBoundingClientRect() };
        moved = false;
        launcher.setPointerCapture(event.pointerId);
    });

    launcher.addEventListener('pointermove', event => {
        if (!start) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
        if (!moved) return;

        const left = Math.max(8, Math.min(window.innerWidth - launcher.offsetWidth - 8, start.rect.left + dx));
        const top = Math.max(8, Math.min(window.innerHeight - launcher.offsetHeight - 8, start.rect.top + dy));
        launcher.style.left = `${left}px`;
        launcher.style.right = 'auto';
        launcher.style.top = `${top}px`;
        launcher.style.bottom = 'auto';
    });

    launcher.addEventListener('pointerup', event => {
        if (!start) return;
        launcher.releasePointerCapture(event.pointerId);
        const rect = launcher.getBoundingClientRect();
        const side = rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
        launcher.style[side] = '18px';
        launcher.style[side === 'left' ? 'right' : 'left'] = 'auto';
        settings().launcherPosition = { side, top: Math.round(rect.top) };
        saveSettings();
        start = null;
        if (!moved) openApp();
    });
}


function ensureNativeMobileLauncher() {
    const host = document.getElementById('leftSendForm');
    if (!host) return;

    let button = document.getElementById('kesatria-native-launcher');
    if (!button) {
        button = document.createElement('button');
        button.id = 'kesatria-native-launcher';
        button.type = 'button';
        button.className = 'interactable kesatria-native-launcher';
        button.title = 'Open Kesatria Command Center';
        button.setAttribute('aria-label', 'Open Kesatria Command Center');
        button.innerHTML = '<span aria-hidden="true">⚔️</span>';

        const extensionButton = document.getElementById('extensionsMenuButton');
        if (extensionButton?.parentElement === host) extensionButton.insertAdjacentElement('afterend', button);
        else host.appendChild(button);
    }

    if (!button.dataset.kesatriaBound) {
        button.dataset.kesatriaBound = 'true';
        const activate = event => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            openApp();
        };
        button.addEventListener('pointerup', activate, { capture: true });
        button.addEventListener('click', activate, { capture: true });
    }
}

function bindDirectOpenControls() {
    const entryOpen = document.getElementById('kesatria-extension-open');
    if (entryOpen && !entryOpen.dataset.kesatriaBound) {
        entryOpen.dataset.kesatriaBound = 'true';
        const activate = event => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            openApp();
        };
        entryOpen.addEventListener('pointerup', activate, { capture: true });
        entryOpen.addEventListener('touchend', activate, { capture: true, passive: false });
        entryOpen.addEventListener('click', activate, { capture: true });
    }
    ensureNativeMobileLauncher();
}

function setupUiEvents() {
    ensureInterfaceMounted();
    bindDirectOpenControls();

    const appDialog = document.getElementById('kesatria-modal-overlay');
    if (appDialog && !appDialog.dataset.kesatriaDialogBound) {
        appDialog.dataset.kesatriaDialogBound = 'true';
        appDialog.addEventListener('click', event => {
            if (event.target === appDialog) closeApp();
        });
        appDialog.addEventListener('close', () => {
            appDialog.classList.remove('is-open');
            document.documentElement.classList.remove('kesatria-modal-open');
            document.body.classList.remove('kesatria-modal-open');
        });
    }

    document.addEventListener('click', event => {
        const openButton = event.target.closest('[data-kesatria-open]');
        if (openButton) {
            event.preventDefault();
            openApp();
            return;
        }

        if (event.target.closest('[data-kesatria-close]')) {
            event.preventDefault();
            closeApp();
            return;
        }

        const tab = event.target.closest('[data-kesatria-tab]');
        if (tab) {
            setTab(tab.dataset.kesatriaTab);
            return;
        }

        const actionButton = event.target.closest('[data-kesatria-action]');
        if (actionButton) {
            const action = registry.get(actionButton.dataset.kesatriaAction);
            if (action?.input) openCommandDialog(action);
            else void runLocalAction(action.id);
            return;
        }

        const cancelButton = event.target.closest('[data-kesatria-cancel]');
        if (cancelButton) queue.cancel(cancelButton.dataset.kesatriaCancel);

        const approveButton = event.target.closest('[data-kesatria-approve]');
        if (approveButton) {
            permissionQueue?.approve(approveButton.dataset.kesatriaApprove);
            syncApprovalToBridge(approveButton.dataset.kesatriaApprove, 'approved');
            return;
        }

        const rejectButton = event.target.closest('[data-kesatria-reject]');
        if (rejectButton) {
            permissionQueue?.reject(rejectButton.dataset.kesatriaReject);
            syncApprovalToBridge(rejectButton.dataset.kesatriaReject, 'rejected');
            return;
        }

        const pairButton = event.target.closest('[data-kesatria-bridge-pair]');
        if (pairButton) {
            void requestBridgePairCode();
            return;
        }

        const tunnelButton = event.target.closest('[data-kesatria-tunnel-fetch]');
        if (tunnelButton) {
            void fetchTunnelUrl();
            return;
        }
    });

    async function fetchTunnelUrl() {
        const manageBase = bridge?.state?.activeEndpoint || bridge?.endpoints?.()[0] || trimBridgeUrl(settings().bridgeUrl);
        if (!manageBase) {
            showToast('Isi dulu Bridge URL Lokal / Remote', 'error');
            return;
        }
        try {
            const { data } = await bridge.fetchJson('/tunnel/status');
            const url = data?.tunnel?.url;
            if (!url) throw new Error('Tunnel belum aktif — nyalakan lewat bot Telegram (/tunnel) atau tombol Tunnel.');
            const input = document.getElementById('kesatria-bridge-url-remote');
            if (input) input.value = url;
            saveFormSettings();
            showToast(`URL tunnel terpasang: ${url}`, 'success');
            log('success', `Tunnel URL dipakai: ${url}`);
        } catch (error) {
            showToast(`Tunnel: ${error.message}`, 'error');
            log('warning', `Ambil URL tunnel gagal: ${error.message}`);
        }
    }

    async function requestBridgePairCode() {
        try {
            const { data } = await bridge.fetchJson('/pair/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: settings().sessionId }) });
            if (!data.ok) throw new Error(data.error || 'Gagal buat kode');
            const input = document.getElementById('kesatria-bridge-pair-code');
            if (input) input.value = data.code;
            showToast(`Kode pairing: ${data.code} — kirim /start ${data.code} ke bot`, 'success');
            log('success', `Pairing code: ${data.code}`);
        } catch (error) {
            showToast(`Pairing gagal: ${error.message}`, 'error');
            log('error', `Pairing code failed: ${error.message}`);
        }
    }

    function syncApprovalToBridge(requestId, status) {
        void bridge.fetchJson('/approval/sync', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId, status, decidedBy: 'local-dashboard' }),
        }).catch(error => log('warning', `Approval sync: ${error.message}`));
    }

    document.getElementById('kesatria-close-dialog')?.addEventListener('click', closeCommandDialog);
    document.getElementById('kesatria-dialog-cancel')?.addEventListener('click', closeCommandDialog);
    document.getElementById('kesatria-dialog-run')?.addEventListener('click', () => {
        if (!pendingDialogAction) return;
        const value = document.getElementById('kesatria-dialog-input')?.value?.trim();
        if (!value) {
            showToast(`${pendingDialogAction.input.label} cannot be empty`, 'error');
            return;
        }
        const action = pendingDialogAction;
        closeCommandDialog();
        void runLocalAction(action.id, { [action.input.field]: value });
    });

    document.getElementById('kesatria-close-result')?.addEventListener('click', closeResult);
    document.getElementById('kesatria-result-copy')?.addEventListener('click', async () => {
        const text = document.getElementById('kesatria-result-content')?.textContent || '';
        await navigator.clipboard.writeText(text);
        showToast('Result copied', 'success');
    });

    document.getElementById('kesatria-command-search')?.addEventListener('input', event => renderActions(event.target.value));
    document.getElementById('kesatria-bridge-toggle')?.addEventListener('click', () => void toggleBridge());
    document.getElementById('kesatria-test-bridge')?.addEventListener('click', () => void testBridge());
    document.getElementById('kesatria-save-settings')?.addEventListener('click', saveFormSettings);
    document.getElementById('kesatria-save-policy')?.addEventListener('click', saveFormSettings);
    document.getElementById('kesatria-reset-session')?.addEventListener('click', resetSession);
    document.getElementById('kesatria-clear-queue')?.addEventListener('click', () => queue.clearCompleted());

    // Providers tab
    document.getElementById('kesatria-add-provider')?.addEventListener('click', showProviderForm);
    document.getElementById('kesatria-provider-cancel')?.addEventListener('click', hideProviderForm);
    document.getElementById('kesatria-provider-save')?.addEventListener('click', saveProviderForm);
    document.getElementById('kesatria-provider-test')?.addEventListener('click', testProviderForm);
    document.getElementById('kesatria-provider-type')?.addEventListener('change', updateProviderFormFields);

    // Runs tab
    document.getElementById('kesatria-clear-runs')?.addEventListener('click', () => {
        stepEvents.clearCompleted();
        renderRuns();
    });
    document.getElementById('kesatria-clear-activity')?.addEventListener('click', () => {
        runtime.update({ activity: [] });
        renderActivity([]);
    });

    // Approvals tab
    document.getElementById('kesatria-clear-audit')?.addEventListener('click', () => {
        auditLog?.clear();
        renderAudit();
    });
    document.getElementById('kesatria-refresh-audit')?.addEventListener('click', () => renderAudit());

    document.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            openApp();
            setTab('commands');
            setTimeout(() => document.getElementById('kesatria-command-search')?.focus(), 50);
        }
        if (event.key === 'Escape') {
            closeCommandDialog();
            closeResult();
        }
    });

    setupLauncherDrag();
}

function bindSillyTavernEvents() {
    const bind = (type, handler) => {
        if (type && eventSource?.on) eventSource.on(type, handler);
    };

    bind(event_types?.APP_READY, () => {
        ensureInterfaceMounted();
        bindDirectOpenControls();
        refreshContextDisplay();
        renderOverview();
    });
    bind(event_types?.CHAT_CHANGED, () => {
        ensureInterfaceMounted();
        bindDirectOpenControls();
        refreshContextDisplay();
        renderOverview();
        log('info', 'Active chat changed');
        if (bridge?.running) void bridge.register().catch(() => {});
    });
    bind(event_types?.MESSAGE_RECEIVED, (messageId) => {
        renderOverview();
        log('info', 'SillyTavern received a new message');
        // Native events belong to GenerationMonitor. Only verified jobs notify Telegram.
    });
    bind(event_types?.GENERATION_STARTED, () => renderOverview());
    bind(event_types?.GENERATION_ENDED, () => renderOverview());
}

async function initializeInternal() {
    migrateSettings();
    sillyTavern = new SillyTavernAdapter({
        getContext,
        eventSource,
        eventTypes: event_types,
        generateQuietPrompt,
        saveChat,
        reloadCurrentChat,
    });

    providerRegistry = new ProviderRegistry({
        getSettings: () => settings(),
        saveSettings,
        dependencies: {
            generateQuietPrompt,
            getContext,
            bridgeClient: bridge,
        },
    });

    stepEvents = new StepEvents({ maxRuns: 50, load: () => settings().runs || [], save: runs => { settings().runs = runs; saveSettings(); } });
    agentRunner = new AgentRunner({
        stepEvents,
        providerRegistry,
        sillyTavern,
    });

    auditLog = new AuditLog({
        load: () => settings().auditLog || [],
        save: entries => { settings().auditLog = entries; saveSettings(); },
    });
    permissionQueue = new PermissionQueue({
        auditLog,
        timeoutMs: settings().approvalTimeoutMs || 600000,
    });
    permissionQueue.subscribe(snapshot => {
        runtime.update({ approvals: snapshot });
        renderApprovals(snapshot);
        for (const request of snapshot.requests || []) {
            if (!approvalForwarded.has(request.id)) {
                approvalForwarded.set(request.id, true);
                void forwardApprovalToBridge(request);
            }
        }
    });

    stepEvents.subscribe(() => renderRuns());

    registerActions();
    createQueue();
    createBridge();

    try {
        await loadInterface();
    } catch (error) {
        console.error('[Kesatria] UI load failed', error);
        return;
    }

    syncSettingsUI();
    bindDirectOpenControls();
    setupUiEvents();
    observeSillyTavernInterface();
    bindSillyTavernEvents();
    renderActions();
    renderQueue();
    renderActivity();
    renderBridgeState();
    refreshContextDisplay();
    renderOverview();
    renderProviders();
    renderRuns();
    renderApprovals();
    renderAudit();
    renderScopes();
    mountWorkspace({ root: document.getElementById('kesatria-v3-root'), bridge, getSettings: settings, saveSettings, toast: showToast });
    ensureInterfaceMounted();
    bindDirectOpenControls();

    log('success', `Kesatria Command Center v${VERSION} loaded`);

    if (settings().autoConnect && settings().enabled && settings().mode !== 'local') {
        try {
            await bridge.start();
        } catch (error) {
            settings().enabled = false;
            saveSettings();
            log('error', `Auto-connect failed: ${error.message}`);
        }
    }

    console.log(`[⚔️ Kesatria] v${VERSION} loaded — local-first command center ready`);
}

export function activate() {
    if (!initializePromise) {
        initializePromise = initializeInternal().catch(error => {
            initializePromise = null;
            console.error('[Kesatria] Initialization failed', error);
            throw error;
        });
    }
    return initializePromise;
}

function scheduleActivation() {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => void activate(), { once: true });
    } else {
        queueMicrotask(() => void activate());
    }
}

scheduleActivation();
