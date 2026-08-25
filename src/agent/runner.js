/**
 * Agent Runner — orchestrates model runs with step events.
 */

export class AgentRunner {
    constructor({ stepEvents, providerRegistry, sillyTavern }) {
        this.stepEvents = stepEvents;
        this.providerRegistry = providerRegistry;
        this.sillyTavern = sillyTavern;
    }

    /**
     * Run a chat completion with visible steps.
     * Example: read chat → compose reply → send as user → verify render
     */
    async run({ label, providerId, messages, options = {}, onStep }) {
        const runId = this.stepEvents.startRun(label, { providerId });

        try {
            // Step 1: Resolve provider
            const resolveStep = this.stepEvents.addStep(runId, 'Resolving provider');
            const provider = this.providerRegistry.instantiate(providerId);
            const config = this.providerRegistry.get(providerId);
            this.stepEvents.completeStep(runId, resolveStep, `${config.name} (${config.type})`);
            if (onStep) onStep('provider_resolved', { providerId, config });

            // Step 2: Prepare request
            const prepStep = this.stepEvents.addStep(runId, 'Preparing request');
            const requestBody = {
                messages,
                model: options.model || config.defaultModel,
                temperature: options.temperature,
                maxTokens: options.maxTokens,
                stream: options.stream || false,
            };
            this.stepEvents.completeStep(runId, prepStep, `${messages.length} messages, model: ${requestBody.model || 'default'}`);
            if (onStep) onStep('request_prepared', requestBody);

            // Step 3: Call provider
            const callStep = this.stepEvents.addStep(runId, 'Calling model');
            const response = await provider.chat({
                ...requestBody,
                signal: options.signal,
                onToken: options.onToken,
            });
            this.stepEvents.completeStep(runId, callStep, `${response.content.length} chars received`);
            if (onStep) onStep('response_received', response);

            // Done
            this.stepEvents.completeRun(runId, response);
            return { runId, response };

        } catch (error) {
            this.stepEvents.failRun(runId, error.message);
            throw error;
        }
    }

    /**
     * Run a takeover action: compose + send to SillyTavern chat.
     */
    async takeover({ providerId, instruction, sendAs = 'user', options = {}, onStep }) {
        const runId = this.stepEvents.startRun(`Takeover: ${instruction.slice(0, 50)}`, { providerId, sendAs });

        try {
            // Step 1: Read current context
            const readStep = this.stepEvents.addStep(runId, 'Reading chat context');
            const context = this.sillyTavern.getChatHistory({ limit: 20, newestFirst: false });
            const character = this.sillyTavern.getCharacterInfo();
            this.stepEvents.completeStep(runId, readStep, `${context.messages.length} messages, char: ${character.character.name}`);
            if (onStep) onStep('context_read', { context, character });

            // Step 2: Compose messages for model
            const composeStep = this.stepEvents.addStep(runId, 'Composing prompt');
            const messages = [
                { role: 'system', content: this.buildSystemPrompt(character, sendAs) },
                ...context.messages.map(m => ({
                    role: m.role === 'assistant' ? 'assistant' : 'user',
                    content: `${m.name}: ${m.content}`,
                })),
                { role: 'user', content: instruction },
            ];
            this.stepEvents.completeStep(runId, composeStep, `${messages.length} messages prepared`);
            if (onStep) onStep('prompt_composed', { messages });

            // Step 3: Call provider
            const callStep = this.stepEvents.addStep(runId, 'Generating reply');
            const provider = this.providerRegistry.instantiate(providerId);
            const config = this.providerRegistry.get(providerId);
            const response = await provider.chat({
                messages,
                model: options.model || config.defaultModel,
                temperature: options.temperature,
                maxTokens: options.maxTokens,
                signal: options.signal,
            });
            this.stepEvents.completeStep(runId, callStep, `${response.content.length} chars`);
            if (onStep) onStep('reply_generated', response);

            // Step 4: Send to SillyTavern
            const sendStep = this.stepEvents.addStep(runId, `Sending as ${sendAs}`);
            const sendResult = await this.sendToSillyTavern(response.content, sendAs, options);
            this.stepEvents.completeStep(runId, sendStep, 'Message sent');
            if (onStep) onStep('message_sent', sendResult);

            // Step 5: Verify render
            const verifyStep = this.stepEvents.addStep(runId, 'Verifying render');
            const verified = await this.verifyRender(response.content);
            if (!verified) {
                this.stepEvents.failStep(runId, verifyStep, 'Message not found in DOM');
                throw new Error('Message sent but not verified in UI');
            }
            this.stepEvents.completeStep(runId, verifyStep, 'Render confirmed');
            if (onStep) onStep('render_verified', {});

            // Done
            this.stepEvents.completeRun(runId, { response, sendResult });
            return { runId, response, sendResult };

        } catch (error) {
            this.stepEvents.failRun(runId, error.message);
            throw error;
        }
    }

    buildSystemPrompt(character, sendAs) {
        const base = `You are roleplaying in SillyTavern. Character: ${character.character.name}. User: ${character.user.name}.`;
        if (sendAs === 'user') {
            return `${base} You are writing as the USER (${character.user.name}). Write only the user's next message, no narration, no character dialogue.`;
        }
        if (sendAs === 'character') {
            return `${base} You are writing as the CHARACTER (${character.character.name}). Stay in character, use their personality and speaking style.`;
        }
        if (sendAs === 'narrator') {
            return `${base} You are the NARRATOR. Write scene descriptions, world events, and narrative transitions. Do not write dialogue for user or character.`;
        }
        return base;
    }

    async sendToSillyTavern(content, sendAs, options = {}) {
        if (sendAs === 'user') {
            return await this.sillyTavern.sendAsUser(content, { waitForReply: options.waitForReply !== false });
        }

        // sendAs character/narrator: write directly to chat array
        const context = this.sillyTavern.context();
        const message = {
            name: sendAs === 'character' ? context.name2 : 'Narrator',
            is_user: false,
            is_system: sendAs === 'narrator',
            mes: content,
            send_date: Date.now(),
            extra: {},
        };

        context.chat.push(message);
        await this.sillyTavern.save();

        // Trigger UI update (SillyTavern internal)
        if (context.eventSource?.emit) {
            context.eventSource.emit('MESSAGE_SENT', context.chat.length - 1);
        }

        return { sent: true, as: sendAs, index: context.chat.length - 1 };
    }

    async verifyRender(content, { timeoutMs = 5000 } = {}) {
        const startedAt = Date.now();
        const snippet = content.slice(0, 50).trim();

        while (Date.now() - startedAt < timeoutMs) {
            const context = this.sillyTavern.context();
            const lastMsg = context.chat[context.chat.length - 1];
            if (lastMsg && lastMsg.mes && lastMsg.mes.includes(snippet)) {
                return true;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        return false;
    }
}
