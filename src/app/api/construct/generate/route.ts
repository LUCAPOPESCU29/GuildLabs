import { NextRequest, NextResponse } from "next/server";
import {
  buildGenerateSystem,
  sanitizeDescription,
  sanitizeAnswers,
  enforceCounts,
  type ConstructError,
} from "@/lib/construct-ai";
import { callGroq, isGroqConfigured, GroqError } from "@/lib/groq";
import { rateLimit, clientIp, sweepExpired, bodyTooLarge } from "@/lib/rate-limit";
import { validateBlueprint, BlueprintInvalid } from "@/lib/blueprint-validate";
import { fallbackBlueprint } from "@/lib/construct-fallback";
import type { Blueprint } from "@/lib/blueprint";

export const runtime = "nodejs";

export type OfflineReason = "not_configured" | "rate_limited" | "upstream";

export type GenerateOk = {
  ok: true;
  blueprint: Blueprint;
  source: "ai" | "offline";
  offlineReason?: OfflineReason;
};

/** Extract JSON even if the model added prose around it, and unwrap {blueprint}/{server} wrappers. */
function parseBlueprintJson(raw: string): unknown {
  const trimmed = raw.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) throw new SyntaxError("No JSON object found");
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.categories)) {
      const nested = obj.blueprint ?? obj.server ?? obj.data;
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        return nested;
      }
    }
  }
  return parsed;
}

function fail(code: ConstructError["code"], error: string, status: number) {
  return NextResponse.json({ ok: false, code, error } satisfies ConstructError, {
    status,
  });
}

export async function POST(req: NextRequest) {
  sweepExpired();
  const limit = rateLimit(`generate:${clientIp(req)}`, 12, 60_000);
  if (!limit.ok) {
    return fail("rate_limited", "Too many requests — give it a moment.", 429);
  }
  if (bodyTooLarge(req)) {
    return fail("bad_request", "Request body is too large.", 413);
  }

  const body = await req.json().catch(() => null);
  const description = sanitizeDescription(body?.description);
  if (!description) {
    return fail("bad_request", "Please describe your server in a bit more detail.", 400);
  }
  const answers = sanitizeAnswers(body?.answers);

  // No key configured → deterministic offline blueprint so the flow still works.
  if (!isGroqConfigured()) {
    return NextResponse.json({
      ok: true,
      blueprint: enforceCounts(fallbackBlueprint(description, answers), description),
      source: "offline",
      offlineReason: "not_configured",
    } satisfies GenerateOk);
  }

  const userContent = [
    `Description:\n${description}`,
    answers.length
      ? `\nClarifying answers:\n${answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n")}`
      : "",
    "\nReturn the blueprint JSON now.",
  ].join("\n");

  const messages = [
    { role: "system" as const, content: buildGenerateSystem() },
    { role: "user" as const, content: userContent },
  ];

  // Try up to 2 attempts if the model emits malformed/unusable JSON on attempt 1.
  let lastValidationErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    try {
      text = await callGroq(messages, { json: true });
    } catch (e) {
      // The model being unreachable shouldn't dead-end the builder. Groq's free
      // tier has a daily token cap, so "rate limited" is a normal daily state,
      // not an exception — serve the deterministic blueprint instead of an error
      // and let the UI label it "offline". A timeout still surfaces, since a
      // retry usually succeeds.
      if (e instanceof GroqError && e.kind === "timeout") {
        return fail("upstream_timeout", "The model took too long — try again.", 504);
      }
      const offlineReason: OfflineReason =
        e instanceof GroqError && e.kind === "not_configured"
          ? "not_configured"
          : e instanceof GroqError && e.kind === "rate_limited"
            ? "rate_limited"
            : "upstream";
      console.error(
        "[construct/generate] Falling back to offline blueprint:",
        e instanceof GroqError ? `${e.kind} (${e.status ?? "no-status"}): ${e.message}` : String(e)
      );
      return NextResponse.json({
        ok: true,
        blueprint: enforceCounts(fallbackBlueprint(description, answers), description),
        source: "offline",
        offlineReason,
      } satisfies GenerateOk);
    }

    try {
      const parsed = parseBlueprintJson(text);
      const blueprint = enforceCounts(validateBlueprint(parsed), description);
      return NextResponse.json({ ok: true, blueprint, source: "ai" } satisfies GenerateOk);
    } catch (e) {
      lastValidationErr = e;
      console.warn(
        `[construct/generate] Attempt ${attempt + 1} produced invalid blueprint:`,
        e instanceof Error ? e.message : String(e)
      );
    }
  }

  if (lastValidationErr instanceof BlueprintInvalid || lastValidationErr instanceof SyntaxError) {
    return fail("invalid_output", "Couldn't generate a valid blueprint — try rephrasing.", 422);
  }
  return fail("upstream_error", "Something went wrong generating your server.", 500);
}
