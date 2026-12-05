// 건강관리부 서버: Claude API 호출(웹 검색 포함)과 기록 저장을 맡는 Cloudflare Worker.
// API 키와 앱 비밀번호는 코드에 넣지 않고 `wrangler secret put`으로 넣는다.
import Anthropic from "@anthropic-ai/sdk";
import { sendPush, type PushSubscriptionJSON, type VapidConfig } from "./push";

export interface Env {
  DATA: KVNamespace;
  ANTHROPIC_API_KEY: string;
  APP_PASSWORD: string;
  ALLOWED_ORIGIN?: string; // 예: https://myname.github.io (쉼표로 여러 개)
  MODEL?: string; // 기본 claude-opus-5-5
  VAPID_PRIVATE_JWK?: string; // 알림 서명용 비공개 키 (secret)
  VAPID_PUBLIC?: string; // 알림 공개 키 (base64url)
  VAPID_SUBJECT?: string; // 알림 보내는 쪽 연락처 (앱 주소)
}

interface ScheduleItem { time: string; text: string; on: boolean }
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const KST_OFFSET_MIN = 9 * 60;

function vapid(env: Env): VapidConfig | null {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC) return null;
  return { privateJwk: env.VAPID_PRIVATE_JWK, publicKey: env.VAPID_PUBLIC, subject: env.VAPID_SUBJECT || "https://example.com" };
}

async function subKey(endpoint: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
  return "push:sub:" + [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function listSubs(env: Env): Promise<{ key: string; sub: PushSubscriptionJSON }[]> {
  const out: { key: string; sub: PushSubscriptionJSON }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.DATA.list({ prefix: "push:sub:", cursor });
    for (const k of page.keys) { const sub = await env.DATA.get<PushSubscriptionJSON>(k.name, "json"); if (sub) out.push({ key: k.name, sub }); }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

/** 모든 기기에 알림을 보내고, 끝난 구독(404/410)은 지운다. */
async function broadcast(env: Env, text: string): Promise<{ sent: number; failed: number }> {
  const v = vapid(env); if (!v) return { sent: 0, failed: 0 };
  let sent = 0, failed = 0;
  for (const { key, sub } of await listSubs(env)) {
    try {
      const st = await sendPush(sub, { title: "건강관리부", body: text, url: "./" }, v);
      if (st === 404 || st === 410) await env.DATA.delete(key);
      if (st >= 200 && st < 300) sent++; else failed++;
    } catch { failed++; }
  }
  return { sent, failed };
}

function parseSchedule(v: unknown): ScheduleItem[] | null {
  if (!Array.isArray(v) || v.length > 12) return null;
  const items: ScheduleItem[] = [];
  for (const x of v) {
    const time = (x as { time?: unknown })?.time, text = (x as { text?: unknown })?.text, on = (x as { on?: unknown })?.on;
    if (typeof time !== "string" || !HHMM.test(time) || typeof text !== "string" || !text.trim() || text.length > 100) return null;
    items.push({ time, text: text.trim(), on: on !== false });
  }
  return items.sort((a, b) => a.time.localeCompare(b.time));
}

/** 10분마다 불려서, 한국 시간으로 이번 10분 칸에 든 알림을 보낸다. */
async function runSchedule(env: Env, now = Date.now()): Promise<void> {
  const items = (await env.DATA.get<ScheduleItem[]>("push:schedule", "json")) ?? [];
  const kst = new Date(now + KST_OFFSET_MIN * 60_000);
  const slot = Math.floor((kst.getUTCHours() * 60 + kst.getUTCMinutes()) / 10);
  const due = items.filter((i) => i.on && Math.floor((Number(i.time.slice(0, 2)) * 60 + Number(i.time.slice(3))) / 10) === slot);
  for (const i of due) await broadcast(env, i.text);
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

// 비밀번호를 여러 번 틀린 곳은 잠시 막는다 (15분에 10번까지).
const MAX_FAILS = 10;
const FAIL_WINDOW_SEC = 15 * 60;
async function failKey(req: Request): Promise<string> {
  const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip)));
  return "fail:" + [...h.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
    const fk = await failKey(req);
    const fails = Number((await env.DATA.get(fk)) ?? 0);
    if (fails >= MAX_FAILS) return json({ error: "locked", message: "비밀번호를 너무 많이 틀렸어요. 15분 뒤에 다시 해 주세요." }, 429, cors);
    if (!(await passwordOk(req, env))) {
      await env.DATA.put(fk, String(fails + 1), { expirationTtl: FAIL_WINDOW_SEC });
      return json({ error: "unauthorized", message: "앱 비밀번호가 맞지 않아요." }, 401, cors);
    }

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

    if (url.pathname.startsWith("/api/push/")) {
      const what = url.pathname.slice("/api/push/".length);
      if (what === "key" && req.method === "GET") return json({ key: env.VAPID_PUBLIC || null }, 200, cors);
      if (what === "subscribe" && req.method === "POST") {
        let b: { subscription?: PushSubscriptionJSON };
        try { b = (await req.json()) as typeof b; } catch { return json({ error: "bad_request", message: "JSON이 아니에요." }, 400, cors); }
        const s = b.subscription;
        if (!s || typeof s.endpoint !== "string" || !s.endpoint.startsWith("https://") || s.endpoint.length > 1000 || typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string") {
          return json({ error: "bad_request", message: "알림 구독 정보가 올바르지 않아요." }, 400, cors);
        }
        await env.DATA.put(await subKey(s.endpoint), JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }));
        return json({ ok: true }, 200, cors);
      }
      if (what === "unsubscribe" && req.method === "POST") {
        let b: { endpoint?: unknown };
        try { b = (await req.json()) as typeof b; } catch { return json({ error: "bad_request", message: "JSON이 아니에요." }, 400, cors); }
        if (typeof b.endpoint === "string") await env.DATA.delete(await subKey(b.endpoint));
        return json({ ok: true }, 200, cors);
      }
      if (what === "schedule" && req.method === "GET") return json({ items: (await env.DATA.get("push:schedule", "json")) ?? [] }, 200, cors);
      if (what === "schedule" && req.method === "PUT") {
        let b: { items?: unknown };
        try { b = (await req.json()) as typeof b; } catch { return json({ error: "bad_request", message: "JSON이 아니에요." }, 400, cors); }
        const items = parseSchedule(b.items);
        if (!items) return json({ error: "bad_request", message: "알림 시간표가 올바르지 않아요 (최대 12개, 시간은 HH:MM, 내용 100자 이하)." }, 400, cors);
        await env.DATA.put("push:schedule", JSON.stringify(items));
        return json({ ok: true, items }, 200, cors);
      }
      if (what === "test" && req.method === "POST") {
        if (!vapid(env)) return json({ error: "no_vapid", message: "서버에 알림 키가 아직 없어요." }, 500, cors);
        return json(await broadcast(env, "알림 잘 와? 이제부터 시간 맞춰 부를게."), 200, cors);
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

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runSchedule(env, event.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
