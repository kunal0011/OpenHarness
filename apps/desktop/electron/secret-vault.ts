import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const SUPPORTED_PROVIDER_SECRETS = [
  {
    envVar: "ANTHROPIC_API_KEY",
    label: "Anthropic",
    placeholder: "sk-ant-...",
  },
  {
    envVar: "OPENAI_API_KEY",
    label: "OpenAI",
    placeholder: "sk-...",
  },
  {
    envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    label: "Google Gemini",
    placeholder: "AIza...",
  },
  {
    envVar: "OLLAMA_API_KEY",
    label: "Ollama Cloud",
    placeholder: "ollama_...",
  },
  {
    envVar: "HARNESS_CLOUD_TOKEN",
    label: "Harness Cloud Space",
    placeholder: "hc_...",
  },
  {
    envVar: "AWS_ACCESS_KEY_ID",
    label: "AWS Bedrock Access Key",
    placeholder: "AKIA...",
  },
  {
    envVar: "AWS_SECRET_ACCESS_KEY",
    label: "AWS Bedrock Secret Key",
    placeholder: "aws-secret...",
  },
  {
    envVar: "AWS_REGION",
    label: "AWS Bedrock Region",
    placeholder: "us-east-1",
  },
] as const;

export type SupportedProviderSecretEnv =
  (typeof SUPPORTED_PROVIDER_SECRETS)[number]["envVar"];

const ALLOWED_ENV_SET = new Set<string>(
  SUPPORTED_PROVIDER_SECRETS.map((s) => s.envVar),
);

export interface SecretCryptoBackend {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export interface ProviderSecretStatus {
  envVar: SupportedProviderSecretEnv;
  label: string;
  configured: boolean;
  maskedHint?: string;
  updatedAt?: number;
}

interface StoredSecretEntry {
  ciphertextB64: string;
  maskedHint: string;
  updatedAt: number;
}

interface SecretVaultFile {
  version: 1;
  entries: Record<string, StoredSecretEntry>;
}

function buildMaskedHint(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 6) {
    return "••••••";
  }
  if (trimmed.length <= 12) {
    return `••••${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

/**
 * Encrypts provider API credentials via the host OS Keychain (`electron.safeStorage`)
 * and stores ciphertext in a 0600 JSON vault file. Never reads or triggers Keychain
 * APIs when the vault file does not exist yet or contains no entries.
 */
export class SecretVault {
  private readonly vaultPath: string;
  private readonly crypto: SecretCryptoBackend;

  constructor(vaultPath: string, cryptoBackend: SecretCryptoBackend) {
    this.vaultPath = vaultPath;
    this.crypto = cryptoBackend;
  }

  private readVaultFile(): SecretVaultFile {
    if (!existsSync(this.vaultPath)) {
      return { version: 1, entries: {} };
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.vaultPath, "utf8"),
      ) as Partial<SecretVaultFile>;
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.entries &&
        typeof parsed.entries === "object" &&
        !Array.isArray(parsed.entries)
      ) {
        return { version: 1, entries: parsed.entries };
      }
    } catch {
      // Fallback to empty vault if corrupted
    }
    return { version: 1, entries: {} };
  }

  private writeVaultFile(data: SecretVaultFile): void {
    mkdirSync(path.dirname(this.vaultPath), { recursive: true });
    writeFileSync(this.vaultPath, JSON.stringify(data, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.vaultPath, 0o600);
    } catch {
      // Ignore chmod failure on unsupported filesystems
    }
  }

  isEncryptionAvailable(): boolean {
    return this.crypto.isEncryptionAvailable();
  }

  listStatus(): ProviderSecretStatus[] {
    const file = this.readVaultFile();
    return SUPPORTED_PROVIDER_SECRETS.map((meta) => {
      const entry = file.entries[meta.envVar];
      if (!entry || !entry.ciphertextB64) {
        return {
          envVar: meta.envVar,
          label: meta.label,
          configured: false,
        };
      }
      return {
        envVar: meta.envVar,
        label: meta.label,
        configured: true,
        maskedHint: entry.maskedHint,
        updatedAt: entry.updatedAt,
      };
    });
  }

  setSecret(envVar: string, plaintext: string): ProviderSecretStatus {
    if (!ALLOWED_ENV_SET.has(envVar)) {
      throw new Error(`Unsupported secret key: ${envVar}`);
    }
    const cleanValue = plaintext.trim();
    if (!cleanValue) {
      throw new Error(`Secret value for ${envVar} cannot be empty`);
    }
    if (!this.crypto.isEncryptionAvailable()) {
      throw new Error("OS Keychain encryption is unavailable on this system");
    }

    const encrypted = this.crypto.encryptString(cleanValue);
    const meta = SUPPORTED_PROVIDER_SECRETS.find((s) => s.envVar === envVar)!;
    const maskedHint = buildMaskedHint(cleanValue);
    const updatedAt = Date.now();

    const file = this.readVaultFile();
    file.entries[envVar] = {
      ciphertextB64: encrypted.toString("base64"),
      maskedHint,
      updatedAt,
    };
    this.writeVaultFile(file);

    return {
      envVar: meta.envVar,
      label: meta.label,
      configured: true,
      maskedHint,
      updatedAt,
    };
  }

  deleteSecret(envVar: string): boolean {
    const file = this.readVaultFile();
    if (!(envVar in file.entries)) {
      return false;
    }
    delete file.entries[envVar];
    this.writeVaultFile(file);
    return true;
  }

  resolveEnvOverrides(): Record<string, string> {
    if (!existsSync(this.vaultPath)) {
      return {};
    }
    const file = this.readVaultFile();
    const entryKeys = Object.keys(file.entries).filter((k) =>
      ALLOWED_ENV_SET.has(k),
    );
    if (entryKeys.length === 0) {
      return {};
    }
    if (!this.crypto.isEncryptionAvailable()) {
      return {};
    }

    const env: Record<string, string> = {};
    for (const key of entryKeys) {
      const entry = file.entries[key];
      if (!entry?.ciphertextB64) continue;
      try {
        const plain = this.crypto.decryptString(
          Buffer.from(entry.ciphertextB64, "base64"),
        );
        if (plain.trim()) {
          env[key] = plain.trim();
        }
      } catch {
        // Skip entries that fail decryption cleanly
      }
    }
    return env;
  }
}
