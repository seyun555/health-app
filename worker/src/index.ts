// 건강관리부 서버: Claude API 호출(웹 검색 포함)과 기록 저장을 맡는 Cloudflare Worker.
// API 키와 앱 비밀번호는 코드에 넣지 않고 `wrangler secret put`으로 넣는다.
import Anthropic from "@anthropic-ai/sdk";

export interface Env {
  DATA: KVNamespace;
  ANTHROPIC_API_KEY: string;
  APP_PASSWORD: string;
  ALLOWED_ORIGIN?: string; // 예: https://myname.github.io (쉼표로 여러 개)
  MODEL?: string; // 기본 claude-opus-5-5
}

const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_PROMPT_CHARS = 60_000;
const MAX_IMAGES = 2;
const MAX_IMAGE_B64 = 7_000_000; // 약 5MB 이미지
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

function corsHeaders(env: Env, req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowed = (env.ALLOWED_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const allow = allowed.length === 0 ? "*" : allowed.includes(origin) ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
}

async function passwordOk(req: Request, env: Env): Promise<boolean> {
  if (!env.APP_PASSWORD) return false;
  const got = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const enc = new TextEncoder();
  // 길이가 달라도 같은 시간이 걸리도록 해시끼리 비교한다.
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(env.APP_PASSWORD)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function listDocs(env: Env): Promise<{ id: string; data: unknown }[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.DATA.list({ prefix: "doc:", cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  const values = await Promise.all(keys.map((k) => env.DATA.get(k, "json")));
  return keys.map((k, i) => ({ id: k.slice(4), data: values[i] })).filter((d) => d.data !== null);
}

interface AiRequest {
  prompt?: unknown;
  images?: unknown;
  search?: unknown;
}

async function runAi(body: AiRequest, env: Env): Promise<{ status: number; body: unknown }> {
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) return { status: 400, body: { error: "bad_request", message: "prompt가 비었거나 너무 길어요." } };

  const rawImages = Array.isArray(body.images) ? body.images : [];
  if (rawImages.length > MAX_IMAGES) return { status: 400, body: { error: "bad_request", message: "사진은 한 번에 2장까지예요." } };
  const imageBlocks: Anthropic.Beta.BetaImageBlockParam[] = [];
  for (const img of rawImages) {
    const mt = (img as { media_type?: unknown })?.media_type;
    const data = (img as { data?: unknown })?.data;
    if (typeof mt !== "string" || !IMAGE_TYPES.includes(mt as ImageType) || typeof data !== "string" || data.length > MAX_IMAGE_B64) {
      return { status: 400, body: { error: "bad_request", message: "지원하지 않는 사진이에요 (JPEG, PNG, WebP, GIF, 5MB 이하)." } };
    }
    imageBlocks.push({ type: "image", source: { type: "base64", media_type: mt as ImageType, data } });
  }

  const search = body.search === true;
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const userContent: Anthropic.Beta.BetaContentBlockParam[] = [...imageBlocks, { type: "text", text: prompt }];
  let messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: userContent }];

  let resp: Anthropic.Beta.BetaMessage | undefined;
  try {
    for (let i = 0; i < 4; i++) {
      resp = await client.beta.messages.create({
        model: env.MODEL || "claude-opus-5-5",
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium" },
        messages,
        ...(search
          ? { tools: [{ type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 3, user_location: { type: "approximate" as const, country: "KR" } }] }
          : {}),
      });
      if (resp.stop_reason !== "pause_turn") break;
      // 검색이 길어져 잠시 멈춘 경우: 받은 내용을 그대로 돌려보내면 서버가 이어서 진행한다.
      messages = [{ role: "user", content: userContent }, { role: "assistant", content: resp.content }];
    }
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return { status: 429, body: { error: "rate_limited", message: "요청이 많아요. 잠시 후 다시 시도해 주세요." } };
    if (err instanceof Anthropic.AuthenticationError) return { status: 502, body: { error: "server_key", message: "서버의 Claude API 키가 맞지 않아요." } };
    if (err instanceof Anthropic.PermissionDeniedError) return { status: 502, body: { error: "server_key", message: "Claude API 키에 권한이 없거나 크레딧이 없어요." } };
    if (err instanceof Anthropic.BadRequestError) return { status: 502, body: { error: "upstream_bad_request", message: err.message } };
    if (err instanceof Anthropic.APIError) return { status: 502, body: { error: "upstream", message: `Claude API 오류 ${err.status ?? ""}` } };
    return { status: 502, body: { error: "upstream", message: "Claude API에 연결하지 못했어요." } };
  }
  if (!resp) return { status: 502, body: { error: "upstream", message: "응답이 없어요." } };
  if (resp.stop_reason === "refusal") return { status: 422, body: { error: "refusal", message: "AI가 이 요청에 답하지 않았어요." } };

  // 검색을 했다면 마지막 검색 결과 뒤의 글이 최종 답이다.
  const blocks = resp.content;
  let lastTool = -1;
  blocks.forEach((b, i) => {
    if (b.type === "server_tool_use" || b.type === "web_search_tool_result") lastTool = i;
  });
  const textAfter = blocks.slice(lastTool + 1).filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
  const text = textAfter || blocks.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");

  return {
    status: 200,
    body: { text, truncated: resp.stop_reason === "max_tokens", model: resp.model, searches: resp.usage.server_tool_use?.web_search_requests ?? 0 },
  };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/api/health") return json({ ok: true }, 200, cors);
    if (!(await passwordOk(req, env))) return json({ error: "unauthorized", message: "앱 비밀번호가 맞지 않아요." }, 401, cors);

    if (url.pathname === "/api/data" && req.method === "GET") return json({ docs: await listDocs(env) }, 200, cors);

    const m = url.pathname.match(/^\/api\/doc\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!DOC_ID.test(id)) return json({ error: "bad_request", message: "잘못된 문서 이름이에요." }, 400, cors);
      if (req.method === "PUT") {
        const text = await req.text();
        if (text.length > MAX_DOC_BYTES) return json({ error: "too_large", message: "기록이 너무 커요." }, 413, cors);
        let data: unknown;
        try { data = JSON.parse(text); } catch { return json({ error: "bad_request", message: "JSON이 아니에요." }, 400, cors); }
        if (!data || typeof data !== "object" || Array.isArray(data)) return json({ error: "bad_request", message: "객체만 저장할 수 있어요." }, 400, cors);
        await env.DATA.put("doc:" + id, JSON.stringify(data));
        return json({ ok: true }, 200, cors);
      }
      if (req.method === "DELETE") {
        await env.DATA.delete("doc:" + id);
        return json({ ok: true }, 200, cors);
      }
    }

    if (url.pathname === "/api/ai" && req.method === "POST") {
      let body: AiRequest;
      try { body = (await req.json()) as AiRequest; } catch { return json({ error: "bad_request", message: "JSON이 아니에요." }, 400, cors); }
      const r = await runAi(body, env);
      return json(r.body, r.status, cors);
    }

    return json({ error: "not_found" }, 404, cors);
  },
} satisfies ExportedHandler<Env>;
