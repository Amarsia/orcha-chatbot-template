import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "orcha_chat_visitor";
const VISITOR_HEADER = "x-orcha-visitor-id";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;
const VISITOR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;

const FALLBACK_KEY = randomBytes(32).toString("hex");

function secret(): string {
  const value = process.env.VISITOR_COOKIE_SECRET?.trim();
  if (value && value.length >= 32) return value;
  if (value) return createHash("sha256").update(value).digest("hex");
  const projectKey = process.env.AMARSIA_PROJECT_KEY?.trim();
  if (projectKey) {
    return createHmac("sha256", "orcha-chat-visitor-v1").update(projectKey).digest("hex");
  }
  return FALLBACK_KEY;
}

function sign(id: string): string {
  return createHmac("sha256", secret()).update(id).digest("base64url");
}

function verifyToken(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const [id, signature] = trimmed.split(".");
  if (!id || !signature || !VISITOR_ID_PATTERN.test(id)) return undefined;
  const expected = Buffer.from(sign(id));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received) ? id : undefined;
}

function cookieValue(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(value.join("="));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function isHttpsRequest(request: Request): boolean {
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto) return forwardedProto === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export type VisitorIdentity = {
  id: string;
  token: string;
  setCookie?: string;
};

const requestVisitors = new WeakMap<Request, VisitorIdentity>();

export function resolveVisitor(request: Request): VisitorIdentity {
  const cached = requestVisitors.get(request);
  if (cached) return cached;

  const existing = cookieValue(request.headers.get("cookie"), COOKIE_NAME);
  const cookieId = existing
    ? VISITOR_ID_PATTERN.test(existing)
      ? existing
      : verifyToken(existing)
    : undefined;

  if (cookieId) {
    const resolved: VisitorIdentity = { id: cookieId, token: `${cookieId}.${sign(cookieId)}` };
    requestVisitors.set(request, resolved);
    return resolved;
  }

  const headerId = verifyToken(request.headers.get(VISITOR_HEADER));
  const https = isHttpsRequest(request);
  const attributes = https
    ? "; SameSite=None; Secure; Partitioned"
    : "; SameSite=Lax";

  if (headerId) {
    const resolved: VisitorIdentity = {
      id: headerId,
      token: `${headerId}.${sign(headerId)}`,
      setCookie: `${COOKIE_NAME}=${encodeURIComponent(headerId)}; Path=/; HttpOnly; Max-Age=${ONE_YEAR_SECONDS}${attributes}`,
    };
    requestVisitors.set(request, resolved);
    return resolved;
  }

  const id = randomUUID();
  const created: VisitorIdentity = {
    id,
    token: `${id}.${sign(id)}`,
    setCookie: `${COOKIE_NAME}=${encodeURIComponent(id)}; Path=/; HttpOnly; Max-Age=${ONE_YEAR_SECONDS}${attributes}`,
  };
  requestVisitors.set(request, created);
  return created;
}

export function withVisitorCookie(
  headers: HeadersInit | undefined,
  visitorOrCookie?: VisitorIdentity | string,
): Headers {
  const result = new Headers(headers);
  if (typeof visitorOrCookie === "string") {
    result.set("Set-Cookie", visitorOrCookie);
  } else if (visitorOrCookie) {
    if (visitorOrCookie.setCookie) result.set("Set-Cookie", visitorOrCookie.setCookie);
    result.set("X-Orcha-Visitor-Id", visitorOrCookie.token);
  }
  return result;
}
