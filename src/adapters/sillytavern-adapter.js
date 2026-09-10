import { GenerationMonitor } from './generation-monitor.js';
function dispatchInput(element) {
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
}

function findFirst(selectors) {
    for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element) return element;
    }
    return null;
}

export class SillyTavernAdapter {
    constructor(dependencies) {
        this.getContext = dependencies.getContext;
        this.monitor = new GenerationMonitor(dependencies);
        this.generateQuietPrompt = dependencies.generateQuietPrompt;
        this.saveChat = dependencies.saveChat;
        this.reloadCurrentChat = dependencies.reloadCurrentChat;
    }

    context() {
        return this.getContext();
    }

    async waitForGeneration({ timeoutMs = 120000, signal, baseline } = {}) {
        const startedAt = Date.now();
        if (!baseline || !this.monitor.supported) throw new Error('Monitor generation tidak tersedia');
        while (Date.now() - startedAt < timeoutMs) {
            signal?.throwIfAborted();
            const context = this.context();
            if (context.chatId !== baseline.chatId || context.chat !== baseline.chat) throw new Error('Chat berubah selama generation');
            if (this.monitor.stopped > baseline.stopped) throw new Error('Generation dihentikan');
            if (this.monitor.started > baseline.started && this.monitor.ended > baseline.ended && !this.monitor.active && Date.now() - this.monitor.lastEvent >= 800) return;
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        throw new Error('Generation did not finish before timeout');
    }

    lastAssistantMessage() {
        const chat = this.context().chat || [];
        for (let index = chat.length - 1; index >= 0; index -= 1) {
            const message = chat[index];
            if (!message.is_user && !message.is_system) {
                return {
                    index,
                    role: 'assistant',
                    name: message.name || this.context().name2 || 'Character',
                    content: message.mes || '',
                    timestamp: message.send_date || null,
                };
            }
        }
        return null;
    }

    async sendAsUser(message, { waitForReply = true, signal } = {}) {
        const text = String(message || '').trim();
        if (!text) throw new Error('Message cannot be empty');
        if (text.startsWith('/')) throw new Error('Slash command tidak diizinkan melalui aksi pesan roleplay');

        const textarea = document.getElementById('send_textarea');
        const sendButton = document.getElementById('send_but');
        if (!textarea || !sendButton) throw new Error('SillyTavern message composer is unavailable');
        if (this.monitor.active || this.context().generating) throw new Error('SillyTavern is currently generating a response');

        if (!this.monitor.supported) throw new Error('Event generation SillyTavern belum tersedia; reload extension');
        if (typeof this.context().generate !== 'function') throw new Error('Native generation API tidak tersedia');
        if (textarea.value.trim()) throw new Error('Composer berisi draf. Kirim atau kosongkan draf sebelum takeover');
        const baseline = this.monitor.baseline();
        signal?.throwIfAborted();
        textarea.value = text;
        dispatchInput(textarea);
        const stop = () => this.context().stopGeneration?.();
        signal?.addEventListener('abort', stop, { once: true });
        try {
            const generation = Promise.resolve(this.context().generate('normal', { signal }));
            if (waitForReply) await generation; // includes the complete native group generation round
            else void generation.catch(() => {});
        } finally { signal?.removeEventListener('abort', stop); }
        signal?.throwIfAborted();
        return this.monitor.wait(baseline, text, { signal, waitForReply });
    }

    async generateQuiet(prompt, { signal } = {}) {
        const text = String(prompt || '').trim();
        if (!text) throw new Error('Prompt cannot be empty');
        signal?.throwIfAborted();
        if (this.monitor.active) throw new Error('SillyTavern sedang menghasilkan jawaban');
        const stop = () => this.context().stopGeneration?.();
        signal?.addEventListener('abort', stop, { once: true });
        let response;
        try { response = await this.generateQuietPrompt({ quietPrompt: text }); }
        finally { signal?.removeEventListener('abort', stop); }
        signal?.throwIfAborted();
        return { prompt: text, response };
    }

    getChatHistory({ limit = 50, offset = 0, newestFirst = false } = {}) {
        const context = this.context();
        const chat = context.chat || [];
        const safeLimit = Math.min(500, Math.max(1, Number(limit) || 50));
        const safeOffset = Math.max(0, Number(offset) || 0);
        const source = newestFirst ? [...chat].reverse() : chat;

        const messages = source.slice(safeOffset, safeOffset + safeLimit).map((message, index) => ({
            index: newestFirst ? chat.length - 1 - (safeOffset + index) : safeOffset + index,
            role: message.is_system ? 'system' : message.is_user ? 'user' : 'assistant',
            name: message.name || (message.is_user ? context.name1 : context.name2),
            content: message.mes || '',
            timestamp: message.send_date || null,
            isSystem: Boolean(message.is_system),
        }));

        return {
            totalMessages: chat.length,
            offset: safeOffset,
            limit: safeLimit,
            newestFirst: Boolean(newestFirst),
            character: context.name2 || null,
            persona: context.name1 || null,
            messages,
        };
    }

    getCharacterInfo() {
        const context = this.context();
        const character = context.characters?.[context.characterId];
        return {
            character: {
                id: context.characterId ?? null,
                name: context.name2 || character?.name || 'Unknown',
                description: context.description || character?.description || '',
                personality: context.personality || character?.personality || '',
                scenario: context.scenario || character?.scenario || '',
                firstMessage: context.first_mes || character?.first_mes || '',
                avatar: character?.avatar || null,
            },
            user: {
                name: context.name1 || 'User',
                persona: context.persona || '',
            },
            chat: {
                id: context.chatId || null,
                messageCount: (context.chat || []).length,
                isGenerating: Boolean(this.monitor.active || context.generating),
            },
        };
    }

    getStatus() {
        const context = this.context();
        return {
            ready: true,
            character: context.name2 || null,
            persona: context.name1 || null,
            chatId: context.chatId || null,
            messageCount: (context.chat || []).length,
            generating: Boolean(this.monitor.active || context.generating),
            timestamp: new Date().toISOString(),
        };
    }

    async stopGeneration() {
        if (!this.monitor.active && !this.context().generating) return { stopped: false, reason: 'No active generation' };
        if (typeof this.context().stopGeneration === 'function') { this.context().stopGeneration(); return { stopped: true }; }
        const button = findFirst(['#mes_stop', '#stop_but', '.mes_stop', '[data-action="stop-generation"]']);
        if (!button) throw new Error('Stop-generation control is unavailable in this SillyTavern version');
        button.click();
        return { stopped: true };
    }

    async runGenerationControl(selectors, options = {}) {
        if (this.monitor.active || this.context().generating) throw new Error('A generation is already running');
        if (!this.monitor.supported) throw new Error('Monitor generation tidak tersedia');
        const button = findFirst(selectors);
        if (!button) throw new Error('Generation control is unavailable in this SillyTavern version');
        const baseline = this.monitor.baseline();
        options.signal?.throwIfAborted();
        const stop = () => this.context().stopGeneration?.();
        options.signal?.addEventListener('abort', stop, { once: true });
        try { button.click(); await this.waitForGeneration({ ...options, baseline }); }
        finally { options.signal?.removeEventListener('abort', stop); }
        return this.lastAssistantMessage();
    }

    async continueGeneration(options) {
        return { continued: true, reply: await this.runGenerationControl(['#mes_continue', '#option_continue', '[data-action="continue"]'], options) };
    }

    async regenerate(options) {
        return { regenerated: true, reply: await this.runGenerationControl(['#option_regenerate', '#regenerate_button', '[data-action="regenerate"]'], options) };
    }

    async save() {
        await this.saveChat();
        return { saved: true, chatId: this.context().chatId || null };
    }

    async reload() {
        await this.reloadCurrentChat();
        return { reloaded: true, chatId: this.context().chatId || null };
    }

    // ─── Fase 3: Takeover actions ────────────────────────────────────────────

    buildMessage({ name, content, isUser = false, isSystem = false }) {
        const context = this.context();
        let sendDate = '';
        try {
            sendDate = typeof context.humanizedDateTime === 'function'
                ? context.humanizedDateTime()
                : new Date().toISOString();
        } catch {
            sendDate = new Date().toISOString();
        }
        return {
            name,
            is_user: isUser,
            is_system: isSystem,
            send_date: sendDate,
            mes: String(content),
            extra: {
                api: 'kesatria',
                gen_started: '',
                gen_finished: '',
            },
        };
    }

    /**
     * Write directly into chat[] as a character message, render it, and save.
     * Group-aware: pass characterName to pick which group member speaks.
     */
    async sendAsCharacter(content, { characterName = null } = {}) {
        const text = String(content || '').trim();
        if (!text) throw new Error('Message cannot be empty');
        const context = this.context();
        if (this.monitor.active || context.generating) throw new Error('SillyTavern is currently generating a response');

        let name = context.name2 || 'Character';
        if (characterName) {
            const members = Array.isArray(context.groups) && context.groupId
                ? (context.groups.find(g => g.id === context.groupId)?.members || [])
                : null;
            if (members) {
                const member = members
                    .map(avatar => (context.characters || []).find(c => c.avatar === avatar))
                    .find(c => c && c.name === characterName);
                if (!member) {
                    const names = members
                        .map(avatar => (context.characters || []).find(c => c.avatar === avatar)?.name)
                        .filter(Boolean);
                    throw new Error(`Character "${characterName}" is not a member of this group. Members: ${names.join(', ') || 'none'}`);
                }
                name = member.name;
            } else if (characterName !== name) {
                // Solo chat: allow explicit rename but only if it matches the active character loosely
                name = characterName;
            }
        } else if (context.groupId) {
            const names = (Array.isArray(context.groups) && context.groups.find(g => g.id === context.groupId)?.members || [])
                .map(avatar => (context.characters || []).find(c => c.avatar === avatar)?.name)
                .filter(Boolean);
            throw new Error(`Group chat is active but no characterName was specified. Members: ${names.join(', ') || 'none'}`);
        }

        const message = this.buildMessage({ name, content: text });
        context.chat.push(message);

        // Render via SillyTavern's own renderer (it reads chat.length - 1)
        if (typeof context.addOneMessage === 'function') {
            context.addOneMessage(message);
        }

        await this.save();
        return { sent: true, as: 'character', name, index: context.chat.length - 1 };
    }

    /** Write a narrator/system message into chat[] (is_system=true). */
    async sendAsNarrator(content) {
        const text = String(content || '').trim();
        if (!text) throw new Error('Message cannot be empty');
        const context = this.context();
        if (this.monitor.active || context.generating) throw new Error('SillyTavern is currently generating a response');

        const message = this.buildMessage({ name: 'System', content: text, isSystem: true });
        context.chat.push(message);

        if (typeof context.addOneMessage === 'function') {
            context.addOneMessage(message);
        }

        await this.save();
        return { sent: true, as: 'narrator', name: 'System', index: context.chat.length - 1 };
    }

    getDomLastMessageText() {
        const element = document.querySelector('#chat .mes.last_mes .mes_text');
        return element ? (element.textContent || '') : '';
    }

    /**
     * Verify a message actually landed: chat array first, DOM second.
     * Array match without DOM match = verified with warning (ST may lag one frame).
     */
    async verifyMessage(content, { timeoutMs = 5000 } = {}) {
        const snippet = String(content || '').slice(0, 50).trim();
        if (!snippet) return { verified: false, reason: 'empty content' };
        const startedAt = Date.now();

        while (Date.now() - startedAt < timeoutMs) {
            const context = this.context();
            const lastMsg = context.chat[context.chat.length - 1];
            const inArray = Boolean(lastMsg?.mes && lastMsg.mes.includes(snippet));
            const inDom = this.getDomLastMessageText().includes(snippet);
            if (inArray && inDom) return { verified: true, inArray, inDom };
            if (inArray) return { verified: true, inArray, inDom, warning: 'DOM not updated yet' };
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        return { verified: false, reason: 'Message not found in chat array or DOM before timeout' };
    }

    async readWorldInfo() {
        const context = this.context();
        const names = new Set();

        // Chat-level lorebook (metadata key 'world_info')
        const chatWorld = context.chatMetadata?.['world_info'];
        if (chatWorld) names.add(chatWorld);

        // Character-attached lorebook
        const character = context.characters?.[context.characterId];
        const charWorld = character?.data?.extensions?.world || character?.world;
        if (charWorld) names.add(charWorld);

        // Globally activated lorebooks (DOM select)
        document.querySelectorAll('#world_info option:checked').forEach(option => {
            if (option.value && option.value !== '') names.add(option.textContent || option.value);
        });

        const books = [];
        for (const name of names) {
            try {
                const response = await fetch('/api/worldinfo/get', {
                    method: 'POST',
                    headers: context.getRequestHeaders(),
                    body: JSON.stringify({ name }),
                    cache: 'no-cache',
                });
                if (!response.ok) {
                    books.push({ name, error: `HTTP ${response.status}` });
                    continue;
                }
                const data = await response.json();
                const entries = Object.values(data?.entries || {}).map(entry => ({
                    uid: entry.uid,
                    comment: entry.comment || '',
                    keys: entry.key || [],
                    content: String(entry.content || '').slice(0, 300),
                    disabled: Boolean(entry.disable),
                    constant: Boolean(entry.constant),
                    order: entry.order ?? null,
                }));
                books.push({
                    name,
                    entryCount: entries.length,
                    activeCount: entries.filter(e => !e.disabled).length,
                    entries,
                });
            } catch (error) {
                books.push({ name, error: error.message });
            }
        }

        return {
            isGroupLoreAvailable: true,
            chatLorebook: chatWorld || null,
            characterLorebook: charWorld || null,
            books,
        };
    }

    async searchWorldInfo(keyword, { limit = 50 } = {}) {
        const query = String(keyword || '').trim().toLowerCase();
        if (!query) throw new Error('Keyword cannot be empty');
        const worldInfo = await this.readWorldInfo();
        const hits = [];
        for (const book of worldInfo.books) {
            if (!Array.isArray(book.entries)) continue;
            for (const entry of book.entries) {
                const haystack = [entry.comment, ...entry.keys, entry.content].join(' ').toLowerCase();
                if (haystack.includes(query)) {
                    hits.push({ book: book.name, ...entry });
                    if (hits.length >= limit) break;
                }
            }
            if (hits.length >= limit) break;
        }
        return { keyword, totalHits: hits.length, hits };
    }

    getPresetSettings() {
        const context = this.context();
        const completion = context.chatCompletionSettings || {};
        const textgen = context.textCompletionSettings || {};

        const modelFields = {
            openai_model: completion.openai_model,
            claude_model: completion.claude_model,
            google_model: completion.google_model,
            openrouter_model: completion.openrouter_model,
            custom_model: completion.custom_model,
            mistralai_model: completion.mistralai_model,
            cohere_model: completion.cohere_model,
        };
        const activeModel = modelFields[completion.chat_completion_source === undefined ? 'openai_model' : ({
            openai: 'openai_model',
            claude: 'claude_model',
            makersuite: 'google_model',
            openrouter: 'openrouter_model',
            custom: 'custom_model',
            mistralai: 'mistralai_model',
            cohere: 'cohere_model',
        }[completion.chat_completion_source] || 'openai_model')] || null;

        return {
            mainApi: context.mainApi || null,
            chatCompletion: {
                chat_completion_source: completion.chat_completion_source,
                model: activeModel,
                modelFields,
                temperature: completion.temp_openai,
                top_p: completion.top_p_openai,
                top_k: completion.top_k_openai,
                max_tokens: completion.openai_max_tokens,
                frequency_penalty: completion.freq_pen_openai,
                presence_penalty: completion.pres_pen_openai,
                stream: completion.stream_openai,
                max_context_unlocked: completion.openai_max_context,
            },
            textCompletion: {
                temperature: textgen.temperature,
                top_p: textgen.top_p,
                top_k: textgen.top_k,
                max_tokens: textgen.genamt,
                frequency_penalty: textgen.frequency_penalty,
                presence_penalty: textgen.presence_penalty,
                repetition_penalty: textgen.repetition_penalty,
                min_p: textgen.min_p,
                top_a: textgen.top_a,
            },
        };
    }

    async applyPresetSettings(patch) {
        if (!patch || typeof patch !== 'object') throw new Error('Patch must be an object');
        const context = this.context();
        const completion = context.chatCompletionSettings;
        const textgen = context.textCompletionSettings;
        if (!completion && !textgen) throw new Error('No sampler settings exposed by getContext()');

        // Whitelist: patch key → [chatCompletionKey, textCompletionKey]
        const mapping = {
            temperature: ['temp_openai', 'temperature'],
            top_p: ['top_p_openai', 'top_p'],
            top_k: ['top_k_openai', 'top_k'],
            max_tokens: ['openai_max_tokens', 'genamt'],
            frequency_penalty: ['freq_pen_openai', 'frequency_penalty'],
            presence_penalty: ['pres_pen_openai', 'presence_penalty'],
            repetition_penalty: [null, 'repetition_penalty'],
            min_p: [null, 'min_p'],
            stream: ['stream_openai', null],
        };

        const applied = [];
        for (const [key, value] of Object.entries(patch)) {
            const [completionKey, textKey] = mapping[key] || [];
            if (value === undefined || value === null || Number.isNaN(value)) continue;
            if (completionKey && completion) {
                completion[completionKey] = value;
                applied.push({ key, target: `chatCompletionSettings.${completionKey}`, value });
            }
            if (textKey && textgen) {
                textgen[textKey] = value;
                applied.push({ key, target: `textCompletionSettings.${textKey}`, value });
            }
            if (!completionKey && !textKey) {
                applied.push({ key, target: null, value, skipped: 'key not whitelisted' });
            }
        }

        if (applied.length && typeof context.saveSettingsDebounced === 'function') {
            context.saveSettingsDebounced();
        }
        return { applied, appliedCount: applied.filter(a => !a.skipped).length };
    }

    getGroupInfo() {
        const context = this.context();
        if (!context.groupId) {
            return { isGroup: false, reason: 'Solo chat is active' };
        }
        const group = (context.groups || []).find(g => g.id === context.groupId);
        if (!group) return { isGroup: true, groupId: context.groupId, error: 'Group not found in context.groups' };

        const members = (group.members || []).map(avatar => {
            const character = (context.characters || []).find(c => c.avatar === avatar);
            return {
                avatar,
                name: character?.name || avatar,
                muted: Array.isArray(group.disabled_members) ? group.disabled_members.includes(avatar) : false,
                version: character?.data?.character_version || null,
            };
        });

        return {
            isGroup: true,
            groupId: group.id,
            name: group.name || null,
            chatId: group.chat_id || context.chatId || null,
            generationMode: group.generation_mode ?? null,
            autoModeDelay: group.auto_mode_delay ?? null,
            memberCount: members.length,
            members,
        };
    }

    getChatMetadata() {
        const context = this.context();
        const metadata = context.chatMetadata || {};
        return {
            chatId: context.chatId || null,
            authorNote: {
                prompt: metadata.note_prompt ?? null,
                interval: metadata.note_interval ?? null,
                depth: metadata.note_depth ?? null,
                position: metadata.note_position ?? null,
                role: metadata.note_role ?? null,
            },
            chatLorebook: metadata.world_info ?? null,
            metadataKeys: Object.keys(metadata),
            // Full raw metadata available for deeper reads (depth prompts, variables, etc.)
            raw: metadata,
        };
    }

    async createCharacter(data) {
        const context = this.context();
        const name = String(data?.name || '').trim();
        if (!name) throw new Error('Character name is required');

        const body = {
            ch_name: name,
            description: String(data.description || ''),
            personality: String(data.personality || ''),
            scenario: String(data.scenario || ''),
            first_mes: String(data.firstMes || data.first_mes || ''),
            mes_example: String(data.mesExample || data.mes_example || ''),
            creator_notes: String(data.creatorNotes || data.creator_notes || ''),
            system_prompt: String(data.systemPrompt || data.system_prompt || ''),
            post_history_instructions: String(data.postHistoryInstructions || data.post_history_instructions || ''),
            creator: String(data.creator || 'kesatria-agent'),
            character_version: String(data.characterVersion || data.character_version || '1.0'),
            tags: Array.isArray(data.tags) ? data.tags : [],
            talkativeness: '0.5',
            depth_prompt_prompt: String(data.depthPromptPrompt || ''),
            depth_prompt_depth: String(data.depthPromptDepth ?? 4),
            depth_prompt_role: String(data.depthPromptRole || 'system'),
            alternate_greetings: Array.isArray(data.alternateGreetings) ? data.alternateGreetings : [],
            fav: 'false',
        };

        const response = await fetch('/api/characters/create', {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify(body),
            cache: 'no-cache',
        });

        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`Character creation failed: HTTP ${response.status} ${detail.slice(0, 200)}`);
        }

        const avatarName = await response.text();

        // Refresh in-memory character list
        if (typeof context.getCharacters === 'function') {
            await context.getCharacters();
        }

        return { created: true, avatar: avatarName, name };
    }
}
