/** Sequential inference queue — replaces C# Channel<InferenceJob> + InferenceWorker. */

export type InferenceJobType = "ocr" | "translate" | "text-seg" | "bubble" | "inpaint";

export interface InferenceJob<TInput = unknown, TOutput = unknown> {
  type: InferenceJobType;
  input: TInput;
  resolve: (result: TOutput) => void;
  reject: (err: Error) => void;
  /** Aborted when the per-job timeout fires; handlers should poll this in loops. */
  signal: AbortSignal;
  /** Timestamp (ms) when the job was enqueued — used to detect deadline expiry before dispatch. */
  enqueuedAt: number;
}

const MAX_QUEUE_DEPTH = 50;
const JOB_TIMEOUT_MS = 120_000; // 2 minutes per inference job

class InferenceQueue {
  private static instance: InferenceQueue;
  private queue: InferenceJob[] = [];
  private processing = false;

  static getInstance(): InferenceQueue {
    if (!InferenceQueue.instance) InferenceQueue.instance = new InferenceQueue();
    return InferenceQueue.instance;
  }

  /**
   * Queues a job. `stop` is the caller giving up (a page run somebody stopped): a job still waiting is taken out of the
   * queue and never runs, and one running is told through its signal, as a timeout tells it — a remote engine drops
   * its request at once, a model on this machine stops at its next check.
   */
  enqueue<TInput, TOutput>(type: InferenceJobType, input: TInput, stop?: AbortSignal): Promise<TOutput> {
    if (stop?.aborted) return Promise.reject(stoppedBy(stop));
    if (this.queue.length >= MAX_QUEUE_DEPTH) {
      return Promise.reject(new Error("Inference queue is full; try again later"));
    }
    const controller = new AbortController();
    return new Promise<TOutput>((resolve, reject) => {
      const job = {
        type,
        input,
        resolve: resolve as (r: unknown) => void,
        reject,
        signal: controller.signal,
        enqueuedAt: Date.now(),
        // Store controller so drain can abort on timeout.
        _controller: controller,
      } satisfies InferenceJob & { _controller: AbortController };
      if (stop) {
        const onStop = (): void => {
          const waiting = this.queue.indexOf(job);
          if (waiting >= 0) {
            this.queue.splice(waiting, 1);
            reject(stoppedBy(stop));
          } else controller.abort(stop.reason);
        };
        stop.addEventListener("abort", onStop, { once: true });
        // Let go once settled either way, so a long run's signal doesn't collect a listener per job
        const letGo = (): void => stop.removeEventListener("abort", onStop);
        job.resolve = (result: unknown) => { letGo(); resolve(result as TOutput); };
        job.reject = (err: Error) => { letGo(); reject(err); };
      }
      this.queue.push(job);
      this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()! as InferenceJob & { _controller?: AbortController };
        const controller = job._controller;
        // Reject immediately if the deadline already expired while queued; otherwise
        // use the remaining budget so total wait + execution never exceeds JOB_TIMEOUT_MS.
        const remaining = JOB_TIMEOUT_MS - (Date.now() - job.enqueuedAt);
        if (remaining <= 0) {
          controller?.abort();
          job.reject(new Error(`Inference job timed out after ${JOB_TIMEOUT_MS}ms`));
          continue;
        }
        const dispatched = this.dispatch(job);
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const timer = new Promise<never>((_, rej) => {
          timerId = setTimeout(() => {
            controller?.abort();
            rej(new Error(`Inference job timed out after ${JOB_TIMEOUT_MS}ms`));
          }, remaining);
        });
        try {
          const result = await Promise.race([dispatched, timer]);
          job.resolve(result);
        } catch (err) {
          job.reject(err instanceof Error ? err : new Error(String(err)));
          // Wait for dispatch to settle so the queue remains strictly sequential and
          // the timed-out handler can no longer access shared inference resources.
          await dispatched.catch(() => {});
        } finally {
          clearTimeout(timerId);
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private async dispatch(job: InferenceJob): Promise<unknown> {
    switch (job.type) {
      case "ocr":       return inferenceHandlers.ocr(job.input, job.signal);
      case "translate": return inferenceHandlers.translate(job.input, job.signal);
      case "text-seg":  return inferenceHandlers["text-seg"](job.input, job.signal);
      case "bubble":    return inferenceHandlers.bubble(job.input, job.signal);
      case "inpaint":   return inferenceHandlers.inpaint(job.input, job.signal);
      default:
        throw new Error(`Unknown inference job type: ${job.type}`);
    }
  }
}

/** What a job stopped by its caller rejects with: the reason it was given, or a plain "stopped". */
function stoppedBy(stop: AbortSignal): Error {
  return stop.reason instanceof Error ? stop.reason : new Error("Stopped");
}

/** Handlers are registered by each service at boot time. */
export const inferenceHandlers: Record<InferenceJobType, (input: unknown, signal: AbortSignal) => Promise<unknown>> = {
  ocr: async () => { throw new Error("OCR service not loaded"); },
  translate: async () => { throw new Error("Translate service not loaded"); },
  "text-seg": async () => { throw new Error("TextSeg service not loaded"); },
  bubble: async () => { throw new Error("Bubble service not loaded"); },
  inpaint: async () => { throw new Error("Inpaint service not loaded"); },
};

export const inferenceQueue = InferenceQueue.getInstance();
