/**
 * Step Event System — observable progress for agent runs.
 * Each run emits step events; dashboard subscribes and renders.
 */

export class StepEvents {
    constructor({ maxRuns = 50, load = () => [], save = () => {} } = {}) {
        this.save = save;
        this.runs = new Map(load().map(run => [run.id, run.status === 'running' ? { ...run, status: 'error', error: 'Interrupted by reload' } : run])); // runId -> { id, label, status, steps[], startedAt, finishedAt }
        this.listeners = new Set();
        this.maxRuns = maxRuns;
        this.runCounter = 0;
    }

    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    emit(event) {
        this.save(this.listRuns({ limit: this.maxRuns }));
        this.listeners.forEach(listener => {
            try {
                listener(event);
            } catch (error) {
                console.error('[StepEvents] Listener error', error);
            }
        });
    }

    startRun(label, meta = {}) {
        const runId = `run-${Date.now()}-${++this.runCounter}`;
        const run = {
            id: runId,
            label,
            status: 'running',
            steps: [],
            startedAt: Date.now(),
            finishedAt: null,
            meta,
        };

        this.runs.set(runId, run);
        this.pruneRuns();
        this.emit({ type: 'run_started', run: { ...run } });
        return runId;
    }

    addStep(runId, label, detail = null) {
        const run = this.runs.get(runId);
        if (!run) return null;

        const step = {
            id: `step-${run.steps.length + 1}`,
            label,
            detail,
            status: 'active',
            startedAt: Date.now(),
            finishedAt: null,
        };

        run.steps.push(step);
        this.emit({ type: 'step_started', runId, step: { ...step } });
        return step.id;
    }

    completeStep(runId, stepId, detail = null) {
        const run = this.runs.get(runId);
        if (!run) return;

        const step = run.steps.find(s => s.id === stepId);
        if (!step) return;

        step.status = 'done';
        step.finishedAt = Date.now();
        if (detail !== null) step.detail = detail;

        this.emit({ type: 'step_completed', runId, step: { ...step } });
    }

    failStep(runId, stepId, error) {
        const run = this.runs.get(runId);
        if (!run) return;

        const step = run.steps.find(s => s.id === stepId);
        if (!step) return;

        step.status = 'error';
        step.finishedAt = Date.now();
        step.error = error;

        this.emit({ type: 'step_failed', runId, step: { ...step } });
    }

    completeRun(runId, result = null) {
        const run = this.runs.get(runId);
        if (!run) return;

        run.status = 'done';
        run.finishedAt = Date.now();
        run.result = result;

        this.emit({ type: 'run_completed', run: { ...run } });
    }

    failRun(runId, error) {
        const run = this.runs.get(runId);
        if (!run) return;

        run.status = 'error';
        run.finishedAt = Date.now();
        run.error = error;

        this.emit({ type: 'run_failed', run: { ...run } });
    }

    getRun(runId) {
        return this.runs.get(runId) || null;
    }

    listRuns({ limit = 50, newestFirst = true } = {}) {
        const all = Array.from(this.runs.values());
        const sorted = newestFirst ? all.sort((a, b) => b.startedAt - a.startedAt) : all;
        return sorted.slice(0, limit);
    }

    clearCompleted() {
        for (const [runId, run] of this.runs.entries()) {
            if (run.status !== 'running') this.runs.delete(runId);
        }
        this.emit({ type: 'runs_cleared' });
    }

    pruneRuns() {
        if (this.runs.size <= this.maxRuns) return;

        const sorted = Array.from(this.runs.entries()).sort((a, b) => a[1].startedAt - b[1].startedAt);
        const toDelete = sorted.slice(0, this.runs.size - this.maxRuns);
        toDelete.forEach(([runId]) => this.runs.delete(runId));
    }
}
