type Job = {
  started: number;
  messageId?: string;
  postAckMs?: number;
  firstResponseMs?: number;
  responseVisible?: boolean;
  firstRenderMs?: number;
  completeMs?: number;
  firstScheduled?: boolean;
  completeScheduled?: boolean;
};
export type ClientQuestionTiming = {
  requestId: string;
  phase: "first-render" | "complete-render";
  postAckMs?: number;
  firstResponseMs?: number;
  firstRenderMs: number;
  completeMs?: number;
  completeRenderMs?: number;
  visible: boolean;
  responseVisible?: boolean;
};
export class QuestionTimings {
  jobs = new Map<string, Job>();
  clock: () => number;
  constructor(clock = () => performance.now()) { this.clock = clock; }
  start(requestId: string) { this.jobs.set(requestId, { started: this.clock() }); }
  drop(requestId: string) { this.jobs.delete(requestId); }
  ack(requestId: string) {
    const job = this.jobs.get(requestId);
    if (job) job.postAckMs = Math.round(this.clock() - job.started);
  }
  received(requestId: string, messageId: string, complete: boolean, visible = true) {
    const job = this.jobs.get(requestId);
    if (!job) return;
    job.messageId = messageId;
    job.firstResponseMs ??= Math.round(this.clock() - job.started);
    job.responseVisible ??= visible;
    if (complete) job.completeMs = Math.round(this.clock() - job.started);
  }
  rendered(messages: { id: string; text: string }[], afterPaint: (done: () => void) => void, report: (row: ClientQuestionTiming) => void, visible: () => boolean) {
    for (const [requestId, job] of this.jobs) {
      if (!messages.some(message => message.id === job.messageId && message.text.trim())) continue;
      const schedule = (complete: boolean) => afterPaint(() => {
        if (this.jobs.get(requestId) !== job) return;
        const elapsed = Math.round(this.clock() - job.started);
        job.firstRenderMs ??= elapsed;
        const row: ClientQuestionTiming = { requestId, phase: complete ? "complete-render" : "first-render", postAckMs: job.postAckMs, firstResponseMs: job.firstResponseMs, firstRenderMs: job.firstRenderMs, visible: visible(), responseVisible: job.responseVisible };
        if (complete) { row.completeMs = job.completeMs; row.completeRenderMs = elapsed; this.jobs.delete(requestId); }
        report(row);
      });
      if (!job.firstScheduled) { job.firstScheduled = true; schedule(false); }
      if (job.completeMs !== undefined && !job.completeScheduled) { job.completeScheduled = true; schedule(true); }
    }
  }
}
