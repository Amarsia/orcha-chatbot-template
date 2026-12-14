import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import type { AgentContentInput, MessageContentInput } from "orchajs";

import { appConfig } from "@/config/app";
import { applyHtmlMeta, requestOrigin } from "@/server/lib/html-meta";
import { AppConfigurationError, getAssistant } from "@/server/lib/orcha-server";
import {
  buildMessagesFromEvents,
  extractActivitiesFromEvents,
  readAllSessionEvents,
} from "@/server/lib/session-timeline";
import { resolveVisitorUpload, saveVisitorUpload, UploadError } from "@/server/lib/uploads";
import { resolveVisitor, withVisitorCookie } from "@/server/lib/visitor";

type AttachmentInput = { id?: unknown };
type ChatRequest = {
  message?: unknown;
  sessionId?: unknown;
  attachments?: unknown;
};

const encoder = new TextEncoder();

function ndjson(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

function sessionName(message: string): string {
  const normalized = message.replace(/\s+/g, " ").trim();
  return normalized.length > 52 ? `${normalized.slice(0, 49).trimEnd()}…` : normalized;
}

export const app = new Hono();

app.onError((error, c) => {
  console.error("[chatbot] Unhandled request error:", error);
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Internal server error." }, 500);
  }
  return c.text("Internal Server Error", 500);
});

app.get("/healthz", (c) => c.json({ ok: true }));

app.post("/api/chat", async (c) => {
  const visitor = resolveVisitor(c.req.raw);

  let body: ChatRequest;
  try {
    body = (await c.req.json()) as ChatRequest;
  } catch {
    return Response.json(
      { error: "Request body must be valid JSON." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  const currentSessionId =
    typeof body.sessionId === "string" && body.sessionId.trim()
      ? body.sessionId.trim()
      : undefined;
  const rawAttachments = Array.isArray(body.attachments)
    ? (body.attachments as AttachmentInput[])
    : [];

  if (message.length > 20_000) {
    return Response.json(
      { error: "Message must be 20,000 characters or fewer." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }
  if (rawAttachments.length > 10) {
    return Response.json(
      { error: "At most 10 attachments can be sent per message." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }
  if (!message && rawAttachments.length === 0) {
    return Response.json(
      { error: "Please enter a message or attach a file." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }

  try {
    const contentItems: MessageContentInput[] = [];
    let firstFileName = "";

    for (const item of rawAttachments) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      if (!id) {
        return Response.json(
          { error: "Invalid attachment reference." },
          { status: 400, headers: withVisitorCookie(undefined, visitor) },
        );
      }
      const { meta, filePath } = await resolveVisitorUpload(visitor.id, id);
      if (!firstFileName) firstFileName = meta.name;
      contentItems.push({
        type: "file",
        filePath,
        mimeType: meta.mimeType,
      });
    }

    if (message) {
      contentItems.push({ type: "text", text: message });
    }

    const content: AgentContentInput =
      rawAttachments.length === 0 && message ? message : contentItems;

    const assistant = getAssistant();
    let baselineSequence = 0;
    if (currentSessionId) {
      const session = await assistant.get(currentSessionId);
      if (session.metadata.visitorId !== visitor.id) {
        return Response.json(
          { error: "Conversation not found." },
          { status: 404, headers: withVisitorCookie(undefined, visitor) },
        );
      }
      const prior = await assistant.events(currentSessionId, { page: 1, pageSize: 1 });
      baselineSequence = prior.throughSequence;
    }

    const titleSource =
      message || (firstFileName ? `Attachment: ${firstFileName}` : appConfig.name);
    const execution = currentSessionId
      ? assistant.resume(currentSessionId, { content })
      : assistant.run({
          content,
          name: sessionName(titleSource) || appConfig.name,
          metadata: { visitorId: visitor.id },
        });

    let clientClosed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (value: unknown) => {
          if (!clientClosed) controller.enqueue(ndjson(value));
        };

        write({
          type: "session",
          sessionId: execution.sessionId,
        });

        let lastActivitiesJson = "";
        let syncing = false;
        const syncActivities = async () => {
          if (clientClosed || syncing) return;
          syncing = true;
          try {
            const allEvents = await readAllSessionEvents(assistant, execution.sessionId);
            const runEvents = allEvents.filter((event) => event.sequence > baselineSequence);
            const activities = extractActivitiesFromEvents(runEvents);
            const serialized = JSON.stringify(activities);
            if (activities.length > 0 && serialized !== lastActivitiesJson) {
              lastActivitiesJson = serialized;
              write({ type: "activities", activities });
            }
          } catch {
            // Session may not have persisted its first events yet
          } finally {
            syncing = false;
          }
        };

        const pollTimer = setInterval(() => {
          void syncActivities();
        }, 1000);

        void (async () => {
          try {
            for await (const snapshot of execution.stream) {
              write({ type: "snapshot", snapshot });
            }

            const result = await execution.result;
            clearInterval(pollTimer);
            await syncActivities();
            write({ type: "result", result });
          } catch (error) {
            clearInterval(pollTimer);
            await syncActivities();
            write({
              type: "error",
              error:
                error instanceof Error
                  ? error.message
                  : "The assistant could not complete this response.",
            });
          } finally {
            clearInterval(pollTimer);
            if (!clientClosed) controller.close();
          }
        })();
      },
      cancel() {
        clientClosed = true;
      },
    });

    return new Response(stream, {
      headers: withVisitorCookie(
        {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache, no-store, no-transform",
          "X-Accel-Buffering": "no",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        },
        visitor,
      ),
    });
  } catch (error) {
    if (error instanceof UploadError) {
      return Response.json(
        { error: error.message },
        { status: error.status, headers: withVisitorCookie(undefined, visitor) },
      );
    }
    const errMsg =
      error instanceof AppConfigurationError
        ? error.message
        : "The assistant could not be started.";
    return Response.json(
      { error: errMsg },
      {
        status: error instanceof AppConfigurationError ? 503 : 500,
        headers: withVisitorCookie(undefined, visitor),
      },
    );
  }
});

app.get("/api/sessions", async (c) => {
  const visitor = resolveVisitor(c.req.raw);
  try {
    const sessions = await getAssistant().list({
      page: 1,
      pageSize: 100,
      metadata: { visitorId: visitor.id },
    });
    return Response.json(sessions, {
      headers: withVisitorCookie({ "Cache-Control": "no-store" }, visitor),
    });
  } catch (error) {
    const message =
      error instanceof AppConfigurationError
        ? error.message
        : "Conversations could not be loaded.";
    return Response.json(
      { error: message },
      {
        status: error instanceof AppConfigurationError ? 503 : 500,
        headers: withVisitorCookie(undefined, visitor),
      },
    );
  }
});

app.get("/api/sessions/:sessionId", async (c) => {
  const visitor = resolveVisitor(c.req.raw);
  const sessionId = c.req.param("sessionId");
  if (!sessionId.startsWith("ses_")) {
    return Response.json(
      { error: "Invalid conversation ID." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }

  try {
    const assistant = getAssistant();
    const session = await assistant.get(sessionId);
    if (session.metadata.visitorId !== visitor.id) {
      return Response.json(
        { error: "Conversation not found." },
        { status: 404, headers: withVisitorCookie(undefined, visitor) },
      );
    }

    const events = await readAllSessionEvents(assistant, sessionId);
    const messages = await buildMessagesFromEvents(events, visitor.id);

    return Response.json(
      { ...session, messages },
      {
        headers: withVisitorCookie({ "Cache-Control": "no-store" }, visitor),
      },
    );
  } catch (error) {
    const message =
      error instanceof AppConfigurationError
        ? error.message
        : "Conversation could not be loaded.";
    return Response.json(
      { error: message },
      {
        status: error instanceof AppConfigurationError ? 503 : 404,
        headers: withVisitorCookie(undefined, visitor),
      },
    );
  }
});

app.post("/api/uploads", async (c) => {
  const visitor = resolveVisitor(c.req.raw);

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return Response.json(
      { error: "Expected multipart/form-data request." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return Response.json(
      { error: "No file provided." },
      { status: 400, headers: withVisitorCookie(undefined, visitor) },
    );
  }

  try {
    const meta = await saveVisitorUpload(visitor.id, file);
    return Response.json(
      {
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        size: meta.size,
        url: `/api/uploads/${encodeURIComponent(meta.id)}`,
      },
      { headers: withVisitorCookie(undefined, visitor) },
    );
  } catch (error) {
    const status = error instanceof UploadError ? error.status : 500;
    const message = error instanceof Error ? error.message : "Could not upload file.";
    return Response.json(
      { error: message },
      { status, headers: withVisitorCookie(undefined, visitor) },
    );
  }
});

app.get("/api/uploads/:fileId", async (c) => {
  const fileId = c.req.param("fileId");
  const visitor = resolveVisitor(c.req.raw);

  try {
    const { meta, filePath } = await resolveVisitorUpload(visitor.id, fileId);
    const bytes = await readFile(filePath);
    const encodedName = encodeURIComponent(meta.name);
    const headers = withVisitorCookie(
      {
        "Content-Type": meta.mimeType,
        "Content-Disposition": `inline; filename*=UTF-8''${encodedName}`,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
      visitor,
    );
    return new Response(bytes, { headers });
  } catch (error) {
    const status = error instanceof UploadError ? error.status : 404;
    const message = error instanceof Error ? error.message : "Attachment not found.";
    return Response.json(
      { error: message },
      { status, headers: withVisitorCookie(undefined, visitor) },
    );
  }
});

const clientRoot = path.resolve(process.cwd(), "dist", "client");
const indexPath = path.join(clientRoot, "index.html");

if (process.env.NODE_ENV === "production" && existsSync(indexPath)) {
  const indexHtml = readFileSync(indexPath, "utf8");
  const renderAppHtml = (c: Context) => {
    const visitor = resolveVisitor(c.req.raw);
    if (visitor.setCookie) c.header("Set-Cookie", visitor.setCookie);
    c.header("X-Orcha-Visitor-Id", visitor.token);
    c.header("Cache-Control", "no-store");
    return c.html(
      applyHtmlMeta(indexHtml, {
        title: appConfig.name,
        description: appConfig.description,
        icon: appConfig.icon,
        origin: requestOrigin(c.req.raw),
      }),
    );
  };
  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("/*", async (c, next) => {
    await next();
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/assets/")) return;
    if (c.res.headers.get("Content-Type")?.includes("text/html")) {
      c.header("Cache-Control", "no-store");
    } else if (c.res.ok && !c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "public, max-age=86400");
    }
  });
  app.get("/", renderAppHtml);
  app.get("/index.html", renderAppHtml);
  app.use("/*", serveStatic({ root: "./dist/client" }));
  app.get("*", renderAppHtml);
}
