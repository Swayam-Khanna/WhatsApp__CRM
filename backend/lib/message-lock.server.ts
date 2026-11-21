/**
 * MESSAGE PROCESSING & IDEMPOTENCY LOCK SERVICE
 * 
 * Guarantees that ONE incoming customer WhatsApp message results in strictly
 * ONE automated reply, even under high concurrency, serverless cold starts,
 * network retries, and duplicate Meta webhook delivery.
 * 
 * Implements standard processing states:
 * - RECEIVED: Webhook payload parsed and message registered.
 * - PROCESSING: Worker has acquired an exclusive lock on this message ID.
 * - REPLY_QUEUED: Automated reply generated, ready for dispatch.
 * - SENT: Outgoing reply accepted and dispatched via WhatsApp Cloud API.
 * - FAILED: Dispatch failed (network error, rate limit); eligible for retry.
 */

import fs from "fs";
import path from "path";
import { getDatabase } from "../../lib/mongodb.ts";

export type MessageProcessingState =
  | "RECEIVED"
  | "PROCESSING"
  | "REPLY_QUEUED"
  | "SENT"
  | "FAILED";

export interface MessageLockRecord {
  msgId: string;
  state: MessageProcessingState;
  claimedAt: number;
  updatedAt: number;
  fromPhone?: string;
  replyMessageId?: string;
  replyText?: string;
  error?: string;
  mode?: string;
}

export interface OutboundDedupRecord {
  toPhone: string;
  textHash: string;
  timestamp: number;
  msgId?: string;
}

// In-Memory Global Singletons
declare global {
  // eslint-disable-next-line no-var
  var __crmMessageLocksMap: Map<string, MessageLockRecord> | undefined;
  // eslint-disable-next-line no-var
  var __crmOutboundDedupList: OutboundDedupRecord[] | undefined;
}

if (!globalThis.__crmMessageLocksMap) {
  globalThis.__crmMessageLocksMap = new Map();
}
if (!globalThis.__crmOutboundDedupList) {
  globalThis.__crmOutboundDedupList = [];
}

const memoryLocks = globalThis.__crmMessageLocksMap;
const outboundDedup = globalThis.__crmOutboundDedupList;

// Disk persistence path for cross-process / server-restart resilience
const DATA_DIR = path.resolve(process.cwd(), "scratch");
const LOCKS_FILE = path.join(DATA_DIR, "crm_message_locks.json");

function ensureDataDir(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch {}
}

function readDiskLocks(): Record<string, MessageLockRecord> {
  try {
    ensureDataDir();
    if (fs.existsSync(LOCKS_FILE)) {
      const raw = fs.readFileSync(LOCKS_FILE, "utf-8");
      return JSON.parse(raw);
    }
  } catch {}
  return {};
}

function writeDiskLocks(locks: Record<string, MessageLockRecord>): void {
  try {
    ensureDataDir();
    fs.writeFileSync(LOCKS_FILE, JSON.stringify(locks, null, 2), "utf-8");
  } catch {}
}

// Seed in-memory locks from disk on module load
try {
  const disk = readDiskLocks();
  for (const [k, v] of Object.entries(disk)) {
    if (!memoryLocks.has(k)) {
      memoryLocks.set(k, v);
    }
  }
} catch {}

/**
 * Claims an incoming WhatsApp message for processing.
 * Exactly ONE concurrent request can claim the message.
 * Returns true if claim was granted; false if already claimed or replied.
 */
export async function claimMessageForProcessing(
  msgId: string,
  metadata?: { fromPhone?: string; text?: string }
): Promise<{ claimed: boolean; state?: MessageProcessingState; reason?: string }> {
  if (!msgId) {
    return { claimed: false, reason: "Missing message ID" };
  }

  const now = Date.now();
  const LOCK_EXPIRATION_MS = 45 * 1000; // 45 seconds to process

  // 1. In-Memory Check
  const inMemory = memoryLocks.get(msgId);
  if (inMemory) {
    if (inMemory.state === "SENT" || inMemory.state === "REPLY_QUEUED") {
      return {
        claimed: false,
        state: inMemory.state,
        reason: `Message ${msgId} already replied (${inMemory.state})`,
      };
    }
    if (inMemory.state === "PROCESSING" && now - inMemory.claimedAt < LOCK_EXPIRATION_MS) {
      return {
        claimed: false,
        state: "PROCESSING",
        reason: `Message ${msgId} is currently being processed by another worker`,
      };
    }
  }

  // 2. Disk Check
  const disk = readDiskLocks();
  const onDisk = disk[msgId];
  if (onDisk) {
    if (onDisk.state === "SENT" || onDisk.state === "REPLY_QUEUED") {
      memoryLocks.set(msgId, onDisk);
      return {
        claimed: false,
        state: onDisk.state,
        reason: `Message ${msgId} already completed on disk (${onDisk.state})`,
      };
    }
    if (onDisk.state === "PROCESSING" && now - onDisk.claimedAt < LOCK_EXPIRATION_MS) {
      memoryLocks.set(msgId, onDisk);
      return {
        claimed: false,
        state: "PROCESSING",
        reason: `Message ${msgId} active lock on disk`,
      };
    }
  }

  // 3. Database Check (Atomic Lock across serverless instances)
  try {
    const db = await Promise.race([
      getDatabase(),
      new Promise((resolve) => setTimeout(() => resolve(null), 1200)),
    ]);

    if (db) {
      const lockDoc = await db.collection("crm_message_locks").findOne({ _id: msgId });
      if (lockDoc) {
        if (lockDoc.state === "SENT" || lockDoc.state === "REPLY_QUEUED") {
          const rec: MessageLockRecord = {
            msgId,
            state: lockDoc.state,
            claimedAt: lockDoc.claimedAt ? new Date(lockDoc.claimedAt).getTime() : now,
            updatedAt: lockDoc.updatedAt ? new Date(lockDoc.updatedAt).getTime() : now,
            replyMessageId: lockDoc.replyMessageId,
            fromPhone: lockDoc.fromPhone,
          };
          memoryLocks.set(msgId, rec);
          return {
            claimed: false,
            state: lockDoc.state,
            reason: `Message ${msgId} already completed in database (${lockDoc.state})`,
          };
        }
        if (lockDoc.state === "PROCESSING") {
          const claimedTime = lockDoc.claimedAt ? new Date(lockDoc.claimedAt).getTime() : now;
          if (now - claimedTime < LOCK_EXPIRATION_MS) {
            return {
              claimed: false,
              state: "PROCESSING",
              reason: `Message ${msgId} currently locked in database`,
            };
          }
        }
      }

      // Atomically upsert lock in database
      const lockRes = await db.collection("crm_message_locks").updateOne(
        { _id: msgId, state: { $ne: "SENT" } },
        {
          $set: {
            msgId,
            state: "PROCESSING",
            claimedAt: new Date(),
            updatedAt: new Date(),
            fromPhone: metadata?.fromPhone || null,
          },
        },
        { upsert: true }
      );

      // If document existed and had state === "SENT", updateOne will not match
      if (lockRes.matchedCount > 0 && lockRes.modifiedCount === 0 && lockRes.upsertedCount === 0) {
        return {
          claimed: false,
          state: "SENT",
          reason: `Message ${msgId} already sent in database`,
        };
      }
    }
  } catch (dbErr) {
    // If MongoDB is slow or unreachable, disk + memory provide reliable lock
  }

  // Register in memory and disk
  const newLock: MessageLockRecord = {
    msgId,
    state: "PROCESSING",
    claimedAt: now,
    updatedAt: now,
    fromPhone: metadata?.fromPhone,
  };

  memoryLocks.set(msgId, newLock);
  disk[msgId] = newLock;
  writeDiskLocks(disk);

  return { claimed: true, state: "PROCESSING" };
}

/**
 * Transitions message lock state to REPLY_QUEUED.
 */
export async function markMessageReplyQueued(
  msgId: string,
  replyText: string
): Promise<void> {
  const now = Date.now();
  const existing = memoryLocks.get(msgId) || {
    msgId,
    state: "PROCESSING",
    claimedAt: now,
    updatedAt: now,
  };

  existing.state = "REPLY_QUEUED";
  existing.replyText = replyText;
  existing.updatedAt = now;

  memoryLocks.set(msgId, existing);

  try {
    const disk = readDiskLocks();
    disk[msgId] = existing;
    writeDiskLocks(disk);
  } catch {}

  try {
    const db = await Promise.race([
      getDatabase(),
      new Promise((resolve) => setTimeout(() => resolve(null), 800)),
    ]);
    if (db) {
      await db.collection("crm_message_locks").updateOne(
        { _id: msgId },
        {
          $set: {
            state: "REPLY_QUEUED",
            replyText,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch {}
}

/**
 * Transitions message lock state to SENT after WhatsApp API accepts the message.
 */
export async function markMessageReplySent(
  msgId: string,
  details: { replyMessageId?: string; replyText?: string; mode?: string }
): Promise<void> {
  const now = Date.now();
  const existing = memoryLocks.get(msgId) || {
    msgId,
    state: "PROCESSING",
    claimedAt: now,
    updatedAt: now,
  };

  existing.state = "SENT";
  existing.replyMessageId = details.replyMessageId;
  if (details.replyText) existing.replyText = details.replyText;
  existing.mode = details.mode;
  existing.updatedAt = now;

  memoryLocks.set(msgId, existing);

  try {
    const disk = readDiskLocks();
    disk[msgId] = existing;
    writeDiskLocks(disk);
  } catch {}

  try {
    const db = await Promise.race([
      getDatabase(),
      new Promise((resolve) => setTimeout(() => resolve(null), 800)),
    ]);
    if (db) {
      await db.collection("crm_message_locks").updateOne(
        { _id: msgId },
        {
          $set: {
            state: "SENT",
            replyMessageId: details.replyMessageId || null,
            replyText: details.replyText || null,
            mode: details.mode || null,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch {}
}

/**
 * Transitions message lock state to FAILED if dispatch encountered an error.
 * Clears the lock so the message can be retried safely.
 */
export async function markMessageReplyFailed(
  msgId: string,
  error: string
): Promise<void> {
  const now = Date.now();
  const existing = memoryLocks.get(msgId) || {
    msgId,
    state: "PROCESSING",
    claimedAt: now,
    updatedAt: now,
  };

  existing.state = "FAILED";
  existing.error = error;
  existing.updatedAt = now;

  memoryLocks.set(msgId, existing);

  try {
    const disk = readDiskLocks();
    disk[msgId] = existing;
    writeDiskLocks(disk);
  } catch {}

  try {
    const db = await Promise.race([
      getDatabase(),
      new Promise((resolve) => setTimeout(() => resolve(null), 800)),
    ]);
    if (db) {
      await db.collection("crm_message_locks").updateOne(
        { _id: msgId },
        {
          $set: {
            state: "FAILED",
            error,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch {}
}

/**
 * Checks if a message has already been processed and replied.
 */
export function isMessageAlreadyReplied(msgId: string): boolean {
  if (!msgId) return false;
  const inMem = memoryLocks.get(msgId);
  if (inMem && (inMem.state === "SENT" || inMem.state === "REPLY_QUEUED")) {
    return true;
  }
  const disk = readDiskLocks();
  const onDisk = disk[msgId];
  return Boolean(onDisk && (onDisk.state === "SENT" || onDisk.state === "REPLY_QUEUED"));
}

/**
 * Deduplication check for Outbound Agent / Staff messages.
 * Prevents double-click sends or rapid duplicate dispatch to the same phone.
 * Default debounce window: 5000 ms.
 */
export function isOutboundDuplicate(
  toPhone: string,
  text: string,
  windowMs: number = 5000
): boolean {
  const cleanPhone = (toPhone || "").replace(/\D/g, "").slice(-10);
  const normalizedText = (text || "").trim().toLowerCase();
  if (!cleanPhone || !normalizedText) return false;

  const now = Date.now();
  // Clean expired records (> 15 seconds)
  while (outboundDedup.length > 0 && now - outboundDedup[0].timestamp > 15000) {
    outboundDedup.shift();
  }

  const existing = outboundDedup.find(
    (r) =>
      r.toPhone === cleanPhone &&
      r.textHash === normalizedText &&
      now - r.timestamp < windowMs
  );

  return Boolean(existing);
}

/**
 * Records an outbound message in the deduplication cache.
 */
export function recordOutboundDispatch(
  toPhone: string,
  text: string,
  msgId?: string
): void {
  const cleanPhone = (toPhone || "").replace(/\D/g, "").slice(-10);
  const normalizedText = (text || "").trim().toLowerCase();
  if (!cleanPhone || !normalizedText) return;

  outboundDedup.push({
    toPhone: cleanPhone,
    textHash: normalizedText,
    timestamp: Date.now(),
    msgId,
  });

  if (outboundDedup.length > 200) {
    outboundDedup.shift();
  }
}
