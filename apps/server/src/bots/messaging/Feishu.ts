import type { EventHandles } from "@larksuiteoapi/node-sdk";

import type { ChannelMessage, ChannelTransport } from "./ChannelTransport.ts";

type MessageEvent = Parameters<NonNullable<EventHandles["im.message.receive_v1"]>>[0];

const logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
const appIdPattern = /^cli_[0-9a-fA-F]{16}$/;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/\s/.test(value);
const resourceId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(value);

function normalize(
  data: MessageEvent,
  appId: string,
  botOpenId?: string,
): ChannelMessage | undefined {
  const { sender, message, tenant_key: tenantId } = data;
  const group = message?.chat_type === "group";
  if (
    data.app_id !== appId ||
    !sender ||
    !message ||
    sender.sender_type !== "user" ||
    (message.chat_type !== "p2p" && !group) ||
    message.root_id ||
    message.parent_id ||
    message.thread_id ||
    (group &&
      (!botOpenId ||
        message.mentions?.some((m) => m.key === "@_all") ||
        !message.mentions?.some((m) => m.key !== "@_all" && m.id?.open_id === botOpenId))) ||
    !identifier(tenantId) ||
    (sender.tenant_key !== undefined && sender.tenant_key !== tenantId) ||
    !identifier(sender.sender_id?.open_id) ||
    !identifier(message.chat_id) ||
    !identifier(message.message_id) ||
    typeof message.create_time !== "string" ||
    !/^\d{1,16}$/.test(message.create_time) ||
    typeof message.content !== "string" ||
    message.content.length > 100_000
  )
    return undefined;
  const sentAt = Number(message.create_time);
  if (!Number.isSafeInteger(sentAt) || sentAt <= 0) return undefined;
  try {
    const content: unknown = JSON.parse(message.content);
    if (!content || typeof content !== "object") return undefined;
    const base = {
      tenantId,
      chatId: message.chat_id,
      senderId: sender.sender_id.open_id,
      messageId: message.message_id,
      sentAt,
      ...(group ? { group: true } : {}),
    };
    if (message.message_type === "text") {
      if (!("text" in content) || typeof content.text !== "string" || content.text.length > 20_000)
        return undefined;
      let text = content.text;
      if (group) {
        for (const mention of message.mentions ?? []) {
          if (mention.id?.open_id === botOpenId && mention.key !== "@_all")
            text = text.split(mention.key).join("");
        }
      }
      if (group) text = text.trim();
      return text ? { ...base, text } : undefined;
    }
    if (group) return undefined;
    if (
      message.message_type === "image" &&
      "image_key" in content &&
      resourceId(content.image_key)
    ) {
      return { ...base, text: "", media: { kind: "image", key: content.image_key, name: "image" } };
    }
    if (
      message.message_type === "file" &&
      "file_key" in content &&
      resourceId(content.file_key) &&
      "file_name" in content &&
      typeof content.file_name === "string" &&
      content.file_name.length > 0 &&
      content.file_name.length <= 255
    ) {
      return {
        ...base,
        text: "",
        media: { kind: "file", key: content.file_key, name: content.file_name },
      };
    }
    return { ...base, text: "", unsupported: true };
  } catch {
    return undefined;
  }
}

export const feishuTransport: ChannelTransport = {
  async register({ appId, signal, onCode }) {
    if (signal.aborted || (appId !== undefined && !appIdPattern.test(appId))) {
      throw new Error("Feishu registration failed");
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    try {
      const sdk = await import("@larksuiteoapi/node-sdk");
      if (controller.signal.aborted) throw new Error("Registration cancelled");
      const result = await sdk.registerApp({
        domain: "accounts.feishu.cn",
        larkDomain: "accounts.feishu.cn",
        signal: controller.signal,
        ...(appId ? { appId } : { createOnly: true }),
        addons: {
          preset: false,
          scopes: { tenant: ["im:message.p2p_msg:readonly", "im:message:send_as_bot"] },
          events: { items: { tenant: ["im.message.receive_v1"] } },
        },
        onStatusChange: ({ status }) => {
          if (status === "domain_switched") controller.abort();
        },
        onQRCodeReady: ({ url, expireIn }) => {
          const parsed = new URL(url);
          if (
            controller.signal.aborted ||
            parsed.protocol !== "https:" ||
            parsed.hostname !== "open.feishu.cn" ||
            parsed.port ||
            parsed.username ||
            parsed.password ||
            parsed.pathname !== "/page/launcher" ||
            !Number.isFinite(expireIn) ||
            expireIn <= 0
          )
            throw new Error("Invalid registration code");
          onCode(url, expireIn);
        },
      });
      if (
        controller.signal.aborted ||
        !appIdPattern.test(result.client_id) ||
        (appId !== undefined && appId !== result.client_id) ||
        !identifier(result.client_secret) ||
        result.user_info?.tenant_brand === "lark"
      )
        throw new Error("Invalid registration result");
      return { appId: result.client_id, secret: result.client_secret };
    } catch {
      throw new Error("Feishu registration failed");
    } finally {
      signal.removeEventListener("abort", abort);
      controller.abort();
    }
  },
  async connect({ credentials, receive, status, signal }) {
    if (
      signal.aborted ||
      !appIdPattern.test(credentials.appId) ||
      !identifier(credentials.secret)
    ) {
      throw new Error("Feishu connection failed");
    }
    status("connecting");
    let sdk: typeof import("@larksuiteoapi/node-sdk");
    try {
      sdk = await import("@larksuiteoapi/node-sdk");
    } catch {
      status("failed");
      throw new Error("Feishu connection failed");
    }
    if (signal.aborted) throw new Error("Feishu connection failed");
    const client = new sdk.Client({
      appId: credentials.appId,
      appSecret: credentials.secret,
      domain: sdk.Domain.Feishu,
      logger,
    });
    let botOpenId: string | undefined;
    const dispatcher = new sdk.EventDispatcher({ logger }).register({
      "im.message.receive_v1": async (data) => {
        if (
          data.app_id !== credentials.appId ||
          data.sender?.sender_type !== "user" ||
          data.message?.root_id ||
          data.message?.parent_id ||
          data.message?.thread_id ||
          (data.message?.chat_type === "group" &&
            (!data.message.mentions?.length ||
              data.message.mentions.some((mention) => mention.key === "@_all")))
        )
          return;
        if (data.message?.chat_type === "group" && !botOpenId) {
          try {
            const result: unknown = await client.request({
              url: "/open-apis/bot/v3/info",
              method: "GET",
            });
            if (
              result &&
              typeof result === "object" &&
              "code" in result &&
              result.code === 0 &&
              "bot" in result &&
              result.bot &&
              typeof result.bot === "object" &&
              "open_id" in result.bot &&
              identifier(result.bot.open_id)
            )
              botOpenId = result.bot.open_id;
          } catch {
            throw new Error("Feishu message handling failed");
          }
          if (!botOpenId) throw new Error("Feishu message handling failed");
        }
        const message = normalize(data, credentials.appId, botOpenId);
        if (message && !signal.aborted && !closed) {
          try {
            await receive(message);
          } catch {
            throw new Error("Feishu message handling failed");
          }
        }
      },
    });
    let closed = false;
    const lifetime = new AbortController();
    let settled = false;
    let rejectReady: (error: Error) => void = () => {};
    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let readinessTimer: ReturnType<typeof setTimeout> | undefined;
    const ws = new sdk.WSClient({
      appId: credentials.appId,
      appSecret: credentials.secret,
      domain: sdk.Domain.Feishu,
      logger,
      autoReconnect: true,
      handshakeTimeoutMs: 15_000,
      onReady: () => {
        if (closed || settled) return;
        settled = true;
        clearTimeout(readinessTimer);
        status("online");
        resolveReady();
      },
      onReconnecting: () => {
        if (!closed) status("connecting");
      },
      onReconnected: () => {
        if (!closed) status("online");
      },
      onError: () => {
        if (closed) return;
        status("failed");
        if (!settled) {
          settled = true;
          clearTimeout(readinessTimer);
          rejectReady(new Error("Feishu connection failed"));
        }
      },
    });
    const close = () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      clearTimeout(readinessTimer);
      signal.removeEventListener("abort", close);
      ws.close({ force: true });
      if (!settled) {
        settled = true;
        rejectReady(new Error("Feishu connection failed"));
      }
    };
    // @effect-diagnostics-next-line globalTimers:off -- The SDK callback adapter owns this cancellable deadline outside Effect.
    readinessTimer = setTimeout(() => {
      if (closed || settled) return;
      settled = true;
      status("failed");
      rejectReady(new Error("Feishu connection failed"));
    }, 45_000);
    readinessTimer.unref();
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    else {
      void ws.start({ eventDispatcher: dispatcher }).catch(() => {
        if (!closed) {
          status("failed");
          if (!settled) {
            settled = true;
            clearTimeout(readinessTimer);
            rejectReady(new Error("Feishu connection failed"));
          }
        }
      });
    }
    try {
      await ready;
    } catch {
      close();
      throw new Error("Feishu connection failed");
    }
    return {
      close,
      async download(messageId, media, downloadSignal: AbortSignal) {
        if (
          closed ||
          signal.aborted ||
          !downloadSignal ||
          downloadSignal.aborted ||
          !resourceId(messageId) ||
          !resourceId(media.key) ||
          (media.kind !== "image" && media.kind !== "file")
        )
          throw new Error("Feishu download failed");
        try {
          const requestSignal = AbortSignal.any([signal, lifetime.signal, downloadSignal]);
          let abortToken: () => void = () => {};
          const tokenAbort = new Promise<never>((_, reject) => {
            abortToken = () => reject(new Error("Invalid resource"));
            requestSignal.addEventListener("abort", abortToken, { once: true });
            if (requestSignal.aborted) abortToken();
          });
          let token: unknown;
          try {
            token = await Promise.race([client.tokenManager.getTenantAccessToken(), tokenAbort]);
          } finally {
            requestSignal.removeEventListener("abort", abortToken);
          }
          if (
            requestSignal.aborted ||
            typeof token !== "string" ||
            !token ||
            token.length > 8192 ||
            /\s/.test(token)
          )
            throw new Error("Invalid resource");
          // @effect-diagnostics-next-line globalFetch:off -- The SDK resource helper cannot pass an abort signal to its HTTP request.
          const response = await fetch(
            `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/resources/${media.key}?type=${media.kind}`,
            {
              method: "GET",
              redirect: "error",
              signal: requestSignal,
              headers: { Authorization: `Bearer ${token}` },
            },
          );
          const stream = response.body;
          if (!stream) throw new Error("Invalid resource");
          const reader = stream.getReader();
          const abort = () => {
            void reader.cancel().catch(() => {});
          };
          requestSignal.addEventListener("abort", abort, { once: true });
          if (requestSignal.aborted) abort();
          try {
            const contentType = response.headers.get("content-type");
            if (
              !response.ok ||
              (contentType && /^(?:application\/json|text\/html)/i.test(contentType))
            )
              throw new Error("Invalid resource");
            const chunks: Uint8Array[] = [];
            let size = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (requestSignal.aborted) throw new Error("Invalid resource");
              if (done) break;
              if (!(value instanceof Uint8Array)) throw new Error("Invalid resource");
              size += value.length;
              if (size > 2 * 1024 * 1024) throw new Error("Invalid resource");
              chunks.push(value);
            }
            if (!size || requestSignal.aborted) throw new Error("Invalid resource");
            return Buffer.concat(chunks, size);
          } finally {
            requestSignal.removeEventListener("abort", abort);
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        } catch {
          throw new Error("Feishu download failed");
        }
      },
      async send(
        chatId,
        text,
        uuid,
        options?: { signal: AbortSignal; authorize: () => Promise<boolean> },
      ) {
        if (
          closed ||
          signal.aborted ||
          !options ||
          options.signal.aborted ||
          !identifier(chatId) ||
          !identifier(uuid) ||
          !text ||
          text.length > 20_000
        ) {
          throw new Error("Feishu send failed");
        }
        try {
          const requestSignal = AbortSignal.any([signal, lifetime.signal, options.signal]);
          const token: unknown = await client.tokenManager.getTenantAccessToken();
          if (
            requestSignal.aborted ||
            typeof token !== "string" ||
            !token ||
            token.length > 8192 ||
            /\s/.test(token) ||
            !(await options.authorize())
          ) {
            throw new Error("Feishu send failed");
          }
          if (requestSignal.aborted) throw new Error("Feishu send failed");
          // @effect-diagnostics-next-line globalFetch:off -- The SDK callback must fence this POST after token acquisition and combine both abort signals.
          const response = await fetch(
            "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
            {
              method: "POST",
              redirect: "error",
              signal: requestSignal,
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                receive_id: chatId,
                msg_type: "text",
                content: JSON.stringify({ text: text.replaceAll("<", "＜").replaceAll(">", "＞") }),
                uuid,
              }),
            },
          );
          const result: unknown = await response.json();
          if (
            !response.ok ||
            !result ||
            typeof result !== "object" ||
            !("code" in result) ||
            result.code !== 0
          ) {
            throw new Error("Feishu send failed");
          }
        } catch {
          throw new Error("Feishu send failed");
        }
      },
    };
  },
};
