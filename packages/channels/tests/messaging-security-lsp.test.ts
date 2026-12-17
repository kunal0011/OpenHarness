import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { GatewayServer } from "@harness/gateway";
import {
  DiscordAdapter,
  LazyLspManager,
  LspClient,
  SlackAdapter,
  TelegramAdapter,
  WhatsAppAdapter,
  verifyDiscordSignature,
  verifySlackSignature,
  verifyTelegramSecretToken,
  verifyWhatsAppSignature,
} from "../src/index";

function encodeLspMessage(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "utf8"),
    body,
  ]);
}

describe("Messaging webhook signature verification & Telegram long-polling (E14-S07)", () => {
  test("SlackAdapter verifies X-Slack-Signature HMAC-SHA256 and rejects tampered/stale requests", () => {
    const signingSecret = "slack-signing-secret-123";
    const nowSec = 1_700_000_000;
    const rawBody = JSON.stringify({ type: "event_callback", event: { text: "hi" } });
    const sig = `v0=${createHmac("sha256", signingSecret)
      .update(`v0:${nowSec}:${rawBody}`, "utf8")
      .digest("hex")}`;

    expect(
      verifySlackSignature({
        signingSecret,
        timestamp: String(nowSec),
        rawBody,
        signature: sig,
        nowSeconds: nowSec + 10,
      }),
    ).toBe(true);

    // Tampered body -> false
    expect(
      verifySlackSignature({
        signingSecret,
        timestamp: String(nowSec),
        rawBody: rawBody + "!",
        signature: sig,
        nowSeconds: nowSec + 10,
      }),
    ).toBe(false);

    // Stale timestamp (>5 min) -> false
    expect(
      verifySlackSignature({
        signingSecret,
        timestamp: String(nowSec - 600),
        rawBody,
        signature: sig,
        nowSeconds: nowSec,
      }),
    ).toBe(false);

    const adapter = new SlackAdapter({
      botToken: "xoxb-test",
      signingSecret,
    });
    expect(
      adapter.verifyWebhookSignature(
        rawBody,
        { "x-slack-request-timestamp": String(nowSec), "x-slack-signature": sig },
        nowSec + 5,
      ),
    ).toBe(true);
    expect(adapter.verifyWebhookSignature(rawBody, {}, nowSec)).toBe(false);
  });

  test("TelegramAdapter verifies X-Telegram-Bot-Api-Secret-Token and runs local getUpdates long-polling", async () => {
    expect(verifyTelegramSecretToken("tg-secret", "tg-secret")).toBe(true);
    expect(verifyTelegramSecretToken("tg-secret", "wrong")).toBe(false);
    expect(verifyTelegramSecretToken("tg-secret", null)).toBe(false);

    let pollCount = 0;
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 100,
                message: {
                  message_id: 1,
                  chat: { id: 42, type: "private" },
                  from: { id: 7, username: "alice" },
                  text: "hello from polling",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      // Wait for abort on second poll
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("aborted");
    }) as unknown as typeof fetch;

    const adapter = new TelegramAdapter({
      botToken: "123:ABC",
      webhookSecretToken: "tg-secret",
      fetchFn: mockFetch,
    });

    expect(
      adapter.verifyWebhookSignature({
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret",
      }),
    ).toBe(true);
    expect(adapter.verifyWebhookSignature({})).toBe(false);

    const received: string[] = [];
    adapter.onInboundMessage(async (msg) => {
      received.push(msg.text);
    });

    await adapter.startLongPolling({ timeoutSeconds: 1 });
    await Bun.sleep(60);
    await adapter.stopLongPolling();

    expect(received).toEqual(["hello from polling"]);
    expect(seenUrls[0]).toContain("/bot123:ABC/getUpdates");
    expect(seenUrls[1]).toContain("offset=101");
  });

  test("DiscordAdapter verifies Ed25519 webhook signatures and rejects forged signatures", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    // Last 32 bytes of Ed25519 SPKI DER are the raw 32-byte public key
    const pubKeyHex = Buffer.from(spkiDer.subarray(spkiDer.length - 32)).toString("hex");

    const timestamp = "1700000123";
    const rawBody = JSON.stringify({ type: 1 });
    const sigHex = cryptoSign(
      null,
      Buffer.from(timestamp + rawBody, "utf8"),
      privateKey,
    ).toString("hex");

    expect(
      await verifyDiscordSignature({
        publicKeyHex: pubKeyHex,
        signatureHex: sigHex,
        timestamp,
        rawBody,
        nowSeconds: 1_700_000_123,
      }),
    ).toBe(true);

    // Stale X-Signature-Timestamp (>5 min replay window) fails closed
    expect(
      await verifyDiscordSignature({
        publicKeyHex: pubKeyHex,
        signatureHex: sigHex,
        timestamp,
        rawBody,
        nowSeconds: 1_700_000_500,
      }),
    ).toBe(false);

    expect(
      await verifyDiscordSignature({
        publicKeyHex: pubKeyHex,
        signatureHex: sigHex,
        timestamp,
        rawBody: '{"type":2}',
        nowSeconds: 1_700_000_123,
      }),
    ).toBe(false);

    const adapter = new DiscordAdapter({
      botToken: "discord-tok",
      publicKey: pubKeyHex,
    });
    const freshTs = String(Math.floor(Date.now() / 1000));
    const freshSigHex = cryptoSign(
      null,
      Buffer.from(freshTs + rawBody, "utf8"),
      privateKey,
    ).toString("hex");
    expect(
      await adapter.verifyWebhookSignature(rawBody, {
        "x-signature-ed25519": freshSigHex,
        "x-signature-timestamp": freshTs,
      }),
    ).toBe(true);
    expect(await adapter.verifyWebhookSignature(rawBody, {})).toBe(false);
  });

  test("WhatsAppAdapter verifies X-Hub-Signature-256 HMAC, uses Meta Cloud API fetch transport, and parses webhook payloads", async () => {
    const appSecret = "wa-app-secret";
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "15551234567", profile: { name: "Bob" } }],
                messages: [
                  {
                    id: "wamid.1",
                    from: "15551234567",
                    type: "text",
                    timestamp: "1700000000",
                    text: { body: "Hi Braid!" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const rawBody = JSON.stringify(payload);
    const sigHeader = `sha256=${createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex")}`;

    expect(
      verifyWhatsAppSignature({ appSecret, rawBody, signatureHeader: sigHeader }),
    ).toBe(true);
    expect(
      verifyWhatsAppSignature({ appSecret, rawBody, signatureHeader: "sha256=deadbeef" }),
    ).toBe(false);

    const sentUrls: string[] = [];
    const adapter = new WhatsAppAdapter({
      accessToken: "wa-tok",
      phoneNumberId: "999888",
      appSecret,
      fetchFn: (async (url: string | URL | Request) => {
        sentUrls.push(String(url));
        return new Response(JSON.stringify({ messages: [{ id: "m1" }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(
      adapter.verifyWebhookSignature(rawBody, { "X-Hub-Signature-256": sigHeader }),
    ).toBe(true);

    const inboundTexts: string[] = [];
    adapter.onInboundMessage(async (msg) => {
      inboundTexts.push(`${msg.peerId}:${msg.text}`);
    });
    expect(await adapter.handleWebhookPayload(payload)).toBe(1);
    expect(inboundTexts).toEqual(["15551234567:Hi Braid!"]);

    await adapter.sendMessage(
      { channel: "whatsapp", peerId: "15551234567" },
      { type: "text", text: "Hello Bob" },
    );
    expect(sentUrls[0]).toBe("https://graph.facebook.com/v21.0/999888/messages");
  });
});

describe("LazyLspManager (E12-S03)", () => {
  test("degrades gracefully to a zero-error no-op when language server binary is absent", async () => {
    const manager = new LazyLspManager({ which: () => null });
    const res = await manager.notifyFileEditedAndCollectErrors(
      "/tmp/ws/app.ts",
      "const x: number = 'bad';\n",
      { workspaceDir: "/tmp/ws" },
    );
    expect(res.available).toBe(false);
    expect(res.diagnostics).toEqual([]);
    expect(res.xmlBlock).toBe("");
    expect(manager.activeServerCount).toBe(0);
  });

  test("lazily initializes mock LSP client, filters to error diagnostics (<= 20), and formats <new_diagnostics>", async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();

    // Mini mock LSP server responding to initialize and publishing diagnostics on didSave
    let incomingBuf = Buffer.alloc(0);
    clientToServer.on("data", (chunk: Buffer) => {
      incomingBuf = Buffer.concat([incomingBuf, chunk]);
      while (true) {
        const idx = incomingBuf.indexOf("\r\n\r\n");
        if (idx === -1) break;
        const header = incomingBuf.subarray(0, idx).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) break;
        const len = Number.parseInt(m[1]!, 10);
        if (incomingBuf.byteLength < idx + 4 + len) break;
        const body = incomingBuf.subarray(idx + 4, idx + 4 + len).toString("utf8");
        incomingBuf = incomingBuf.subarray(idx + 4 + len);
        const msg = JSON.parse(body) as { id?: number; method?: string; params?: Record<string, unknown> };

        if (msg.method === "initialize" && msg.id !== undefined) {
          serverToClient.write(
            encodeLspMessage({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }),
          );
        } else if (msg.method === "shutdown" && msg.id !== undefined) {
          serverToClient.write(
            encodeLspMessage({ jsonrpc: "2.0", id: msg.id, result: null }),
          );
        } else if (msg.method === "textDocument/didSave") {
          const td = msg.params?.textDocument as { uri?: string } | undefined;
          const uri = td?.uri ?? pathToFileURL("/tmp/ws/src/main.ts").toString();
          serverToClient.write(
            encodeLspMessage({
              jsonrpc: "2.0",
              method: "textDocument/publishDiagnostics",
              params: {
                uri,
                diagnostics: [
                  {
                    range: { start: { line: 4, character: 6 }, end: { line: 4, character: 10 } },
                    severity: 1,
                    message: "Type 'string' is not assignable to type 'number'.",
                  },
                  {
                    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
                    severity: 2,
                    message: "Unused warning should be filtered out",
                  },
                ],
              },
            }),
          );
        }
      }
    });

    const manager = new LazyLspManager({
      createClient: () =>
        new LspClient({
          input: serverToClient,
          output: clientToServer,
          requestTimeoutMs: 2000,
        }),
    });

    const result = await manager.notifyFileEditedAndCollectErrors(
      "/tmp/ws/src/main.ts",
      "const x: number = 'oops';\n",
      { workspaceDir: "/tmp/ws", timeoutMs: 750, maxDiagnostics: 20 },
    );

    expect(result.available).toBe(true);
    expect(result.languageId).toBe("typescript");
    expect(result.timedOut).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.formatted).toBe(
      "src/main.ts:5:7 Type 'string' is not assignable to type 'number'.",
    );
    expect(result.xmlBlock).toContain("<new_diagnostics>");
    expect(result.xmlBlock).toContain("src/main.ts:5:7");
    expect(manager.activeServerCount).toBe(1);

    await manager.shutdownAll();
    expect(manager.activeServerCount).toBe(0);
  });
});

describe("V4-E02-S04 & V4-E06-S03: Real Slack/Discord/Telegram/WhatsApp Gateway Webhook E2E", () => {
  test("GatewayServer verifies Slack, Discord, Telegram, and WhatsApp signatures, rejects unknown/unsigned, and serves WhatsApp GET challenge even with daemonToken set", async () => {
    const slackSecret = "slack-e2e-sec";
    const tgSecret = "tg-e2e-sec-tok";
    const waSecret = "wa-e2e-app-sec";
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer)
      .subarray(-32)
      .toString("hex");

    const gw = new GatewayServer({
      port: 0,
      daemonToken: "gw-secret-bearer-token",
      whatsappVerifyToken: "wa-verify-123",
    });
    gw.registerAdapter(new SlackAdapter({ botToken: "xoxb-test", signingSecret: slackSecret }));
    gw.registerAdapter(new DiscordAdapter({ botToken: "disc-test", publicKey: spkiHex }));
    gw.registerAdapter(new TelegramAdapter({ botToken: "123:tg", webhookSecretToken: tgSecret }));
    gw.registerAdapter(
      new WhatsAppAdapter({
        accessToken: "wa-tok",
        phoneNumberId: "1001",
        appSecret: waSecret,
      }),
    );

    const { url } = await gw.start();
    try {
      // Unknown source -> 404 even without daemonToken
      const unknownRes = await fetch(`${url}/webhooks/unknown-app`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "evil" }),
      });
      expect(unknownRes.status).toBe(404);

      // Unsigned Slack, Discord, Telegram, WhatsApp -> 401
      const badSlack = await fetch(`${url}/webhooks/slack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_id: "ev-bad", event: { text: "hi" } }),
      });
      expect(badSlack.status).toBe(401);

      const badDisc = await fetch(`${url}/webhooks/discord`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "disc-bad", type: 1 }),
      });
      expect(badDisc.status).toBe(401);

      const badTg = await fetch(`${url}/webhooks/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ update_id: 900, message: { text: "bad" } }),
      });
      expect(badTg.status).toBe(401);

      const badWa = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "wa-bad" }),
      });
      expect(badWa.status).toBe(401);

      // Signed Slack -> 200 verified & queued
      const slackTs = String(Math.floor(Date.now() / 1000));
      const slackBody = JSON.stringify({
        type: "event_callback",
        event_id: "ev-slack-1",
        event: { type: "message", text: "hello slack", channel: "C1", user: "U1" },
      });
      const slackSig = `v0=${createHmac("sha256", slackSecret)
        .update(`v0:${slackTs}:${slackBody}`, "utf8")
        .digest("hex")}`;
      const okSlack = await fetch(`${url}/webhooks/slack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": slackTs,
          "x-slack-signature": slackSig,
        },
        body: slackBody,
      });
      expect(okSlack.status).toBe(200);
      expect(((await okSlack.json()) as { verified: boolean }).verified).toBe(true);

      // Signed Discord Interaction -> 200 verified & queued
      const discTs = String(Math.floor(Date.now() / 1000));
      const discBody = JSON.stringify({
        id: "disc-1",
        type: 2,
        data: { name: "ask" },
      });
      const discSig = cryptoSign(null, Buffer.from(`${discTs}${discBody}`, "utf8"), privateKey).toString(
        "hex",
      );
      const okDisc = await fetch(`${url}/webhooks/discord`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": discTs,
          "x-signature-ed25519": discSig,
        },
        body: discBody,
      });
      expect(okDisc.status).toBe(200);
      expect(((await okDisc.json()) as { verified: boolean }).verified).toBe(true);

      // Signed Telegram -> 200 verified & queued
      const okTg = await fetch(`${url}/webhooks/telegram`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": tgSecret,
        },
        body: JSON.stringify({ update_id: 901, message: { text: "hi tg" } }),
      });
      expect(okTg.status).toBe(200);
      expect(((await okTg.json()) as { verified: boolean }).verified).toBe(true);

      // WhatsApp GET challenge -> 200 & Signed POST -> 200 verified & queued
      const waChallenge = await fetch(
        `${url}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify-123&hub.challenge=chal-99`,
      );
      expect(waChallenge.status).toBe(200);
      expect(await waChallenge.text()).toBe("chal-99");

      const waBody = JSON.stringify({
        id: "wa-1",
        entry: [{ changes: [{ value: { messages: [{ id: "m1", text: { body: "hi" } }] } }] }],
      });
      const waSig = `sha256=${createHmac("sha256", waSecret).update(waBody, "utf8").digest("hex")}`;
      const okWa = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": waSig,
        },
        body: waBody,
      });
      expect(okWa.status).toBe(200);
      expect(((await okWa.json()) as { verified: boolean }).verified).toBe(true);

      // Stale X-Signature-Timestamp (>5 min old) on POST /webhooks/discord is rejected with 401
      const staleTs = String(Math.floor(Date.now() / 1000) - 600);
      const staleSig = cryptoSign(
        null,
        Buffer.from(`${staleTs}${discBody}`, "utf8"),
        privateKey,
      ).toString("hex");
      const staleDisc = await fetch(`${url}/webhooks/discord`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": staleTs,
          "x-signature-ed25519": staleSig,
        },
        body: discBody,
      });
      expect(staleDisc.status).toBe(401);
    } finally {
      await gw.stop();
    }
  });

  test("Discord type:2 interaction, Slack 200 ok:false & 429, Telegram group from.id + offset + callback_query, and WhatsApp dedup", async () => {
    // 1. Discord type:2 application command interaction extraction
    const discord = new DiscordAdapter({ botToken: "d-tok", publicKey: "00".repeat(32) });
    const discordInbound: Array<{ peerId: string; text: string }> = [];
    discord.onInboundMessage(async (msg) => {
      discordInbound.push({ peerId: msg.peerId, text: msg.text });
    });
    await discord.handleWebhookPayload({
      id: "int-2",
      type: 2,
      channel_id: "chan-9",
      member: { user: { id: "user-42" } },
      data: { name: "ask", options: [{ name: "q", value: "status" }] },
    });
    expect(discordInbound).toEqual([{ peerId: "user-42", text: "/ask status" }]);

    // 2. Slack HTTP 200 { ok: false } throws and HTTP 429 retries/throws cleanly
    const slackFail = new SlackAdapter({
      botToken: "xoxb-fail",
      fetchFn: (async () =>
        new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    await expect(
      slackFail.sendMessage({ channel: "slack", peerId: "C1" }, { type: "text", text: "hi" }),
    ).rejects.toThrow(/channel_not_found/);

    let slackAttempts = 0;
    const slack429 = new SlackAdapter({
      botToken: "xoxb-429",
      fetchFn: (async () => {
        slackAttempts += 1;
        return new Response("rate_limited", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }) as unknown as typeof fetch,
    });
    await expect(
      slack429.sendMessage({ channel: "slack", peerId: "C1" }, { type: "text", text: "hi" }),
    ).rejects.toThrow(/429/);
    expect(slackAttempts).toBe(2);

    // 3. Telegram group from.id routing, callback_query, and persisted offsetFilePath
    const tgDir = mkdtempSync(join(tmpdir(), "harness-tg-offset-"));
    try {
      const offsetFilePath = join(tgDir, "tg-offset.txt");
      const tg1 = new TelegramAdapter({
        botToken: "tg-tok",
        offsetFilePath,
      });
      const tgInbound: Array<{ peerId: string; text: string; chatId?: unknown }> = [];
      tg1.onInboundMessage(async (msg) => {
        tgInbound.push({ peerId: msg.peerId, text: msg.text, chatId: msg.metadata?.chatId });
      });
      await tg1.handleUpdate({
        update_id: 500,
        message: {
          message_id: 1,
          date: 1700000000,
          chat: { id: -100999, type: "supergroup" },
          from: { id: 777, is_bot: false },
          text: "group ping",
        },
      });
      await tg1.handleUpdate({
        update_id: 501,
        callback_query: {
          id: "cq-1",
          from: { id: 888, is_bot: false },
          data: "approve:perm-1",
          message: {
            message_id: 2,
            date: 1700000001,
            chat: { id: -100999, type: "supergroup" },
          },
        },
      });
      expect(tgInbound).toEqual([
        { peerId: "777", text: "group ping", chatId: "-100999" },
        { peerId: "888", text: "approve:perm-1", chatId: "-100999" },
      ]);

      // New TelegramAdapter instance restores persisted offset (502) from disk
      const seenPollUrls: string[] = [];
      let pollCalls = 0;
      const tg2 = new TelegramAdapter({
        botToken: "tg-tok",
        offsetFilePath,
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          seenPollUrls.push(String(url));
          pollCalls += 1;
          if (pollCalls > 1 || init?.signal?.aborted) {
            await new Promise<void>((res) => {
              const t = setTimeout(res, 50);
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(t);
                res();
              });
            });
          }
          return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await tg2.startLongPolling({ timeoutSeconds: 1 });
      await Bun.sleep(20);
      await tg2.stopLongPolling();
      expect(seenPollUrls[0]).toContain("offset=502");
    } finally {
      rmSync(tgDir, { recursive: true, force: true });
    }

    // 4. WhatsApp duplicate message ID suppression
    const wa = new WhatsAppAdapter({
      accessToken: "wa-tok",
      phoneNumberId: "12345",
      appSecret: "wa-sec",
    });
    const waTexts: string[] = [];
    wa.onInboundMessage(async (msg) => {
      waTexts.push(msg.text);
    });
    const dupPayload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid-dup-1",
                    from: "15550001111",
                    type: "text",
                    timestamp: "1700000000",
                    text: { body: "first" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(await wa.handleWebhookPayload(dupPayload)).toBe(1);
    expect(await wa.handleWebhookPayload(dupPayload)).toBe(0);
    expect(waTexts).toEqual(["first"]);
  });
});
