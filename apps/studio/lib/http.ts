import { ZodError } from "zod";

export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    message: string,
    /** Extra fields for the client (e.g. `fields` of a missing_copy error). */
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function errorResponse(err: unknown): Response {
  if (err instanceof Error && err.name === "RegenerateRefusedError") return Response.json({ error: { type: "regenerate_refused", message: err.message } }, { status: 400 });
  if (err instanceof ApiError) return Response.json({ error: { ...err.details, type: err.type, message: err.message } }, { status: err.status });
  if (err instanceof ZodError) {
    const msg = err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return Response.json({ error: { type: "invalid_input", message: msg } }, { status: 400 });
  }
  if (err instanceof SyntaxError) return Response.json({ error: { type: "invalid_json", message: err.message } }, { status: 400 });
  console.error(err);
  return Response.json({ error: { type: "internal", message: (err as Error)?.message ?? "Internal error" } }, { status: 500 });
}

export async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  return text.trim() ? JSON.parse(text) : {};
}
