import { createHash } from "node:crypto";
import type { ChatSdkStatePersistence, ChatSdkStateScope } from "../../chat-sdk-state.js";

/** Matrix records share the company- and endpoint-scoped compare-and-set store. */
export class MatrixState {
  constructor(
    private readonly scope: ChatSdkStateScope,
    private readonly persistence: ChatSdkStatePersistence,
  ) {}

  private key(key: string): string {
    return `matrix:${createHash("sha256").update(key).digest("hex")}`;
  }

  async read<T>(key: string): Promise<T | null> {
    const row = await this.persistence.read(this.scope, this.key(key));
    if (!row || (row.expiresAt && row.expiresAt.getTime() <= Date.now())) return null;
    return row.value as T;
  }

  async write<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    for (let attempt = 0; attempt < 16; attempt++) {
      const row = await this.persistence.read(this.scope, this.key(key));
      const saved = await this.persistence.compareAndSet({
        ...this.scope,
        key: this.key(key),
        expectedVersion: row?.version ?? null,
        expiresAt: ttlMs ? new Date(Date.now() + ttlMs) : null,
        value,
      });
      if (saved) return;
    }
    throw new Error("Matrix state changed concurrently; retry");
  }
}
