import { join } from "node:path";
import {
  AsyncKeyedMutex,
  readJsonFileOrDefault,
  writeJsonAtomic,
} from "./file-lock";

/** Configuration for {@link SwarmMailbox}. */
export interface SwarmMailboxOptions {
  dir: string;
}

/** Stored swarm message delivered to an agent's JSON inbox. */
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

interface MailboxFileSchema {
  messages: MailboxMessage[];
}

function sanitizeAgentId(agentId: string): string {
  const trimmed = agentId.trim();
  if (!trimmed) {
    throw new Error("Agent id must be a non-empty string");
  }
  return trimmed.replace(
    /[^a-zA-Z0-9_-]/g,
    (ch) => `_${ch.charCodeAt(0).toString(16)}_`,
  );
}

/**
 * File-locked, atomic JSON inbox/mailbox per swarm agent.
 */
export class SwarmMailbox {
  readonly dir: string;
  private readonly mutex = new AsyncKeyedMutex();

  constructor(options: SwarmMailboxOptions | string) {
    this.dir = typeof options === "string" ? options : options.dir;
  }

  private getMailboxPath(agentId: string): string {
    return join(this.dir, `${sanitizeAgentId(agentId)}.json`);
  }

  private async readMailbox(agentId: string): Promise<MailboxFileSchema> {
    const filePath = this.getMailboxPath(agentId);
    const data = await readJsonFileOrDefault<MailboxFileSchema>(filePath, {
      messages: [],
    });
    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
    };
  }

  /** Appends a message to `to`'s inbox using an async mutex and atomic rename. */
  async sendMessage(
    from: string,
    to: string,
    subject: string,
    body: unknown,
  ): Promise<MailboxMessage> {
    const filePath = this.getMailboxPath(to);
    return this.mutex.runExclusive(filePath, async () => {
      const mailbox = await this.readMailbox(to);
      const message: MailboxMessage = {
        id: crypto.randomUUID(),
        from,
        to,
        subject,
        body,
        createdAt: Date.now(),
        read: false,
      };
      mailbox.messages.push(message);
      await writeJsonAtomic(filePath, mailbox);
      return { ...message };
    });
  }

  /** Returns all unread messages currently in `agentId`'s inbox. */
  async readUnread(agentId: string): Promise<MailboxMessage[]> {
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const mailbox = await this.readMailbox(agentId);
      return mailbox.messages
        .filter((msg) => !msg.read)
        .map((msg) => ({ ...msg }));
    });
  }

  /** Marks the specified message IDs as acknowledged (`read: true`). */
  async acknowledge(agentId: string, messageIds: string[]): Promise<number> {
    if (messageIds.length === 0) {
      return 0;
    }
    const idSet = new Set(messageIds);
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const mailbox = await this.readMailbox(agentId);
      const now = Date.now();
      let count = 0;
      for (const msg of mailbox.messages) {
        if (idSet.has(msg.id) && !msg.read) {
          msg.read = true;
          msg.acknowledgedAt = now;
          count += 1;
        }
      }
      if (count > 0) {
        await writeJsonAtomic(filePath, mailbox);
      }
      return count;
    });
  }

  /** Returns all messages (read and unread) for `agentId`. */
  async listMessages(agentId: string): Promise<MailboxMessage[]> {
    const filePath = this.getMailboxPath(agentId);
    return this.mutex.runExclusive(filePath, async () => {
      const mailbox = await this.readMailbox(agentId);
      return mailbox.messages.map((msg) => ({ ...msg }));
    });
  }
}
