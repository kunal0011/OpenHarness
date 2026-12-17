import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { AsyncKeyedMutex, readJsonFileOrDefault } from "./file-lock";

/** Configuration for {@link SwarmMailbox}. */
export interface SwarmMailboxOptions {
  dir: string;
  /** Maximum number of per-agent mailbox indexes cached in memory (default: 500). */
  maxCachedMailboxes?: number;
}

/** Stored swarm message delivered to an agent's inbox. */
export interface MailboxMessage {
  id: string;
  from: string;
  to: string;
  subject: string;
  body: unknown;
  createdAt: number;
  read: boolean;
  acknowledgedAt?: number;
}

interface LegacyMailboxFileSchema {
  messages: MailboxMessage[];
}

type MailboxNdjsonEntry =
  | { op: "msg"; message: MailboxMessage }
  | { op: "ack"; ids: string[]; acknowledgedAt: number };

interface AgentMailboxIndex {
  messages: MailboxMessage[];
  byId: Map<string, MailboxMessage>;
}

function sanitizeAgentId(agentId: string): string {
  const trimmed = agentId.trim();
  if (!trimmed) {
    throw new Error("Agent id must be a non-empty string");
  }
  const slug =
    trimmed
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent";
  const digest = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 24);
  return `${slug}-${digest}`;
}

function cloneMessage(msg: MailboxMessage): MailboxMessage {
  return { ...msg };
}

/**
 * File-locked, append-only NDJSON inbox/mailbox per swarm agent with
 * collision-free agent ID hashing and an indexed in-memory read cache.
 */
export class SwarmMailbox {
  readonly dir: string;
  private readonly mutex = new AsyncKeyedMutex();
  private readonly cache = new Map<string, AgentMailboxIndex>();
  private readonly maxCachedMailboxes: number;
  private dirEnsured = false;

  constructor(options: SwarmMailboxOptions | string) {
    this.dir = typeof options === "string" ? options : options.dir;
    this.maxCachedMailboxes = Math.max(
      1,
      typeof options === "string" ? 500 : (options.maxCachedMailboxes ?? 500),
    );
  }

  private getMailboxPath(agentId: string): string {
    return join(this.dir, `${sanitizeAgentId(agentId)}.ndjson`);
  }

  private getLegacyMailboxPath(agentId: string): string {
    return join(this.dir, `${sanitizeAgentId(agentId)}.json`);
  }

  private async ensureDir(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(this.dir, { recursive: true });
    this.dirEnsured = true;
  }

  private setCache(filePath: string, index: AgentMailboxIndex): void {
    if (this.cache.has(filePath)) {
      this.cache.delete(filePath);
    } else if (this.cache.size >= this.maxCachedMailboxes) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(filePath, index);
  }

  private async loadIndex(agentId: string, filePath: string): Promise<AgentMailboxIndex> {
    const cached = this.cache.get(filePath);
    if (cached) {
      // Refresh LRU order
      this.cache.delete(filePath);
      this.cache.set(filePath, cached);
      return cached;
    }

    const index: AgentMailboxIndex = {
      messages: [],
      byId: new Map(),
    };

    let rawNdjson: string | null = null;
    try {
      rawNdjson = await readFile(filePath, "utf8");
    } catch (err) {
      if (
        !(
          err &&
          typeof err === "object" &&
          "code" in err &&
          (err as { code?: string }).code === "ENOENT"
        )
      ) {
        throw err;
      }
    }

    if (rawNdjson !== null) {
      for (const line of rawNdjson.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: MailboxNdjsonEntry;
        try {
          parsed = JSON.parse(trimmed) as MailboxNdjsonEntry;
        } catch {
          // Ignore trailing partial line from a crashed append
          continue;
        }
        if (parsed.op === "msg" && parsed.message && typeof parsed.message.id === "string") {
          const msg = cloneMessage(parsed.message);
          index.messages.push(msg);
          index.byId.set(msg.id, msg);
        } else if (parsed.op === "ack" && Array.isArray(parsed.ids)) {
          for (const id of parsed.ids) {
            const target = index.byId.get(id);
            if (target && !target.read) {
              target.read = true;
              target.acknowledgedAt = parsed.acknowledgedAt;
            }
          }
        }
      }
    } else {
      // Fallback read for legacy .json mailboxes
      const legacy = await readJsonFileOrDefault<LegacyMailboxFileSchema>(
        this.getLegacyMailboxPath(agentId),
        { messages: [] },
      );
      if (Array.isArray(legacy.messages)) {
        for (const rawMsg of legacy.messages) {
          const msg = cloneMessage(rawMsg);
          index.messages.push(msg);
          index.byId.set(msg.id, msg);
        }
      }
    }

    this.setCache(filePath, index);
    return index;
  }

  /** Appends a message to `to`'s inbox using an O(1) append-only NDJSON write under an async mutex. */
  async sendMessage(
    from: string,
    to: string,
    subject: string,
    body: unknown,
  ): Promise<MailboxMessage> {
    const filePath = this.getMailboxPath(to);
    return this.mutex.runExclusive(filePath, async () => {
      await this.ensureDir();
      const message: MailboxMessage = {
        id: crypto.randomUUID(),
        from,
        to,
        subject,
        body,
        createdAt: Date.now(),
        read: false,
      };
      const entry: MailboxNdjsonEntry = { op: "msg", message };
      await appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");

      const cached = this.cache.get(filePath);
      if (cached) {
        const stored = cloneMessage(message);
        cached.messages.push(stored);
        cached.byId.set(stored.id, stored);
        this.cache.delete(filePath);
        this.cache.set(filePath, cached);
      }

      return cloneMessage(message);
    });
  }

  /** Returns all unread messages currently in `agentId`'s inbox. */
  async readUnread(agentId: string): Promise<MailboxMessage[]> {
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const index = await this.loadIndex(agentId, filePath);
      return index.messages
        .filter((msg) => !msg.read)
        .map(cloneMessage);
    });
  }

  /** Marks the specified message IDs as acknowledged (`read: true`) via append-only NDJSON record. */
  async acknowledge(agentId: string, messageIds: string[]): Promise<number> {
    if (messageIds.length === 0) {
      return 0;
    }
    const idSet = new Set(messageIds);
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const index = await this.loadIndex(agentId, filePath);
      const now = Date.now();
      const ackedIds: string[] = [];
      for (const id of idSet) {
        const msg = index.byId.get(id);
        if (msg && !msg.read) {
          msg.read = true;
          msg.acknowledgedAt = now;
          ackedIds.push(id);
        }
      }
      if (ackedIds.length > 0) {
        await this.ensureDir();
        const entry: MailboxNdjsonEntry = {
          op: "ack",
          ids: ackedIds,
          acknowledgedAt: now,
        };
        await appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
      }
      return ackedIds.length;
    });
  }

  /** Returns all messages (read and unread) for `agentId`. */
  async listMessages(agentId: string): Promise<MailboxMessage[]> {
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const index = await this.loadIndex(agentId, filePath);
      return index.messages.map(cloneMessage);
    });
  }
}
