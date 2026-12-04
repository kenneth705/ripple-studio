import { getProjectOr404 } from "@/lib/projects";
import { errorResponse } from "@/lib/http";
import { activeRun, lastRun, latestRunIdOnDisk, readRunLog, subscribe, type BusMessage } from "@/lib/runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * SSE (contracts §8): replays the requested / active / last run's progress log, then streams
 * live `progress`, `manifest` and `done` events for the project. `: ping` every 15 s.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  let id: string;
  try {
    id = (await params).id;
    await getProjectOr404(id);
  } catch (err) {
    return errorResponse(err);
  }
  const requested = new URL(req.url).searchParams.get("run_id");
  const enc = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          closed = true;
        }
      };
      // Replay (disk) and live (bus) can overlap for the same event; drop progress events whose per-run seq was sent.
      const lastSeq = new Map<string, number>();
      const send = (msg: BusMessage) => {
        if (msg.event === "progress") {
          const { run_id, seq } = msg.data as { run_id: string; seq?: number };
          if (typeof seq === "number") {
            if (seq <= (lastSeq.get(run_id) ?? 0)) return;
            lastSeq.set(run_id, seq);
          }
        }
        write(`event: ${msg.event}\ndata: ${JSON.stringify(msg.data)}\n\n`);
      };

      // Buffer live messages while the replay is read from disk.
      let buffer: BusMessage[] | null = [];
      const unsubscribe = subscribe(id, (msg) => (buffer ? buffer.push(msg) : send(msg)));
      const ping = setInterval(() => write(": ping\n\n"), 15_000);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        unsubscribe();
        try {
          controller.close();
        } catch {}
      };
      req.signal.addEventListener("abort", cleanup, { once: true });

      write(": connected\n\n");
      const active = activeRun(id);
      const runId = requested ?? active?.run_id ?? lastRun(id)?.run_id ?? (await latestRunIdOnDisk(id));
      if (runId) {
        const events = await readRunLog(id, runId);
        for (const e of events) send({ event: "progress", data: e });
        if (!active || active.run_id !== runId) {
          const known = lastRun(id);
          const status = known?.run_id === runId && known.status !== "running" ? known.status : events.some((e) => e.status === "failed") ? "failed" : "succeeded";
          if (events.length) send({ event: "done", data: { run_id: runId, status, error: known?.run_id === runId ? known.error : undefined } });
        }
      }
      const pending = buffer ?? [];
      buffer = null;
      for (const msg of pending) send(msg);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
