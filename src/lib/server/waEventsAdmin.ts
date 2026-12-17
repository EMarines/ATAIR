import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { Bucket } from '@google-cloud/storage';
import type { WaAttachment, WaEvent } from '$lib/types';

type AuditActorType = NonNullable<WaEvent['actorType']>;
type AuditStatus = NonNullable<WaEvent['auditStatus']>;
type WaEventStatus = NonNullable<WaEvent['status']>;

export const OUTBOX_LEASE_MS = 30_000;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB

export function buildWaEventId(
  direction: 'inbound' | 'outbound',
  messageId: string | undefined,
  timestampMs: number,
  contactId: string
): string {
  const cleanMsg = (messageId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (cleanMsg) {
    return `${direction}_${cleanMsg}`;
  }
  return `${direction}_${timestampMs}_${contactId.slice(0, 12)}`;
}

export function isZernioMediaHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'zernio.com' || host.endsWith('.zernio.com');
  } catch {
    return false;
  }
}

export interface OutboxAcquireInput {
  contactId: string;
  eventId: string;
  direction: 'inbound' | 'outbound';
  channel: 'whatsapp_api' | 'whatsapp_echo' | 'whatsapp_manual';
  text: string;
  timestampMs: number;
  messageId?: string;
  conversationId?: string;
  rawSource?: string;
  n8nForwardRequired: boolean;
  actorType: AuditActorType;
  actorId: string;
  auditStatus?: AuditStatus;
  nowMs?: number;
}

export type OutboxAcquireResult =
  | { action: 'acquired'; eventId: string }
  | { action: 'retry_forward'; eventId: string; existingData: Record<string, unknown> }
  | { action: 'already_done'; eventId: string }
  | { action: 'in_flight'; eventId: string };

/**
 * Adquiere un lock atómico idempotente en `contacts/{contactId}/wa_events/{eventId}`
 * con lease de 30s para evitar reprocesamiento o reenvíos duplicados a n8n.
 */
export async function runInboundOutboxTransaction(
  db: Firestore,
  input: OutboxAcquireInput
): Promise<OutboxAcquireResult> {
  const nowMs = input.nowMs ?? Date.now();
  const ref = db
    .collection('contacts')
    .doc(input.contactId)
    .collection('wa_events')
    .doc(input.eventId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = (snap.data() || {}) as Record<string, unknown>;
      const status = data.status as WaEventStatus | undefined;
      const n8nRequired = Boolean(data.n8nForwardRequired ?? input.n8nForwardRequired);
      const startedAt = Number(data.processingStartedAtMs || 0);

      if (status === 'forwarded' || (status === 'ready_to_forward' && !n8nRequired)) {
        return { action: 'already_done', eventId: input.eventId };
      }
      if (status === 'ready_to_forward' && n8nRequired) {
        return { action: 'retry_forward', eventId: input.eventId, existingData: data };
      }
      if (status === 'processing' && nowMs - startedAt < OUTBOX_LEASE_MS) {
        return { action: 'in_flight', eventId: input.eventId };
      }

      tx.set(
        ref,
        {
          status: 'processing',
          processingStartedAtMs: nowMs,
          updatedAt: nowMs
        },
        { merge: true }
      );
      return { action: 'acquired', eventId: input.eventId };
    }

    tx.set(ref, {
      contactId: input.contactId,
      direction: input.direction,
      channel: input.channel,
      text: input.text,
      timestampMs: input.timestampMs,
      createdAt: nowMs,
      updatedAt: nowMs,
      messageId: input.messageId ?? null,
      conversationId: input.conversationId ?? null,
      rawSource: input.rawSource ?? 'webhook',
      status: 'processing' satisfies WaEventStatus,
      processingStartedAtMs: nowMs,
      n8nForwardRequired: input.n8nForwardRequired,
      actorType: input.actorType,
      actorId: input.actorId,
      auditStatus: input.auditStatus ?? 'ok'
    });

    return { action: 'acquired', eventId: input.eventId };
  });
}

export interface RawIncomingMedia {
  url: string;
  mimeType?: string;
  filename?: string;
  kind?: 'image' | 'video' | 'audio' | 'document';
  caption?: string;
}

export async function stageAdminWaMedia(
  bucket: Bucket | null,
  params: {
    contactId: string;
    eventId: string;
    mediaItems: RawIncomingMedia[];
    zernioApiKey?: string;
    metaAccessToken?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<WaAttachment[]> {
  if (!bucket || params.mediaItems.length === 0) return [];
  const fetchFn = params.fetchImpl ?? fetch;
  const results: WaAttachment[] = [];

  for (let i = 0; i < params.mediaItems.length; i += 1) {
    const item = params.mediaItems[i];
    if (!item?.url) continue;

    try {
      const headers: Record<string, string> = {};
      if (isZernioMediaHost(item.url)) {
        if (params.zernioApiKey?.trim()) {
          headers.Authorization = `Bearer ${params.zernioApiKey.trim()}`;
        }
      } else if (params.metaAccessToken?.trim()) {
        headers.Authorization = `Bearer ${params.metaAccessToken.trim()}`;
      }

      const res = await fetchFn(item.url, {
        headers,
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) continue;

      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_MEDIA_BYTES) continue;

      const contentType =
        item.mimeType || res.headers.get('content-type') || 'application/octet-stream';
      const ext = contentType.split('/')[1]?.split(';')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
      const safeName = (item.filename || `media_${i + 1}.${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const storagePath = `wa_media/${params.contactId}/${params.eventId}_${i}_${safeName}`;
      const token = randomUUID();

      await bucket.file(storagePath).save(Buffer.from(arrayBuf), {
        resumable: false,
        metadata: {
          contentType,
          metadata: {
            firebaseStorageDownloadTokens: token
          }
        }
      });

      const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(
        storagePath
      )}?alt=media&token=${token}`;

      const kind =
        item.kind ||
        (contentType.startsWith('image/')
          ? 'image'
          : contentType.startsWith('video/')
            ? 'video'
            : contentType.startsWith('audio/')
              ? 'audio'
              : 'document');

      results.push({
        url: downloadUrl,
        path: storagePath,
        mimeType: contentType,
        filename: safeName,
        sizeBytes: arrayBuf.byteLength,
        mediaType: kind
      });
    } catch {
      // No bloquear el procesamiento del mensaje si falla la descarga de un adjunto
    }
  }

  return results;
}

export async function finalizeInboundOutboxAndBinnacle(
  db: Firestore,
  params: {
    contactId: string;
    eventId: string;
    text: string;
    timestampMs: number;
    direction: 'inbound' | 'outbound';
    channel: 'whatsapp_api' | 'whatsapp_echo' | 'whatsapp_manual';
    messageId?: string;
    attachments: WaAttachment[];
    n8nForwardRequired: boolean;
    actorType: AuditActorType;
    actorId: string;
    action: string;
    comment: string;
    nowMs?: number;
  }
): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const batch = db.batch();

  const eventRef = db
    .collection('contacts')
    .doc(params.contactId)
    .collection('wa_events')
    .doc(params.eventId);

  batch.set(
    eventRef,
    {
      status: 'ready_to_forward' satisfies WaEventStatus,
      attachments: params.attachments,
      n8nForwardRequired: params.n8nForwardRequired,
      updatedAt: nowMs
    },
    { merge: true }
  );

  const binnacleRef = db
    .collection('contacts')
    .doc(params.contactId)
    .collection('binnacles')
    .doc(params.eventId);

  batch.set(
    binnacleRef,
    {
      comment: params.comment,
      action: params.action,
      timestamp: params.timestampMs,
      createdBy: params.actorId,
      actorType: params.actorType,
      actorId: params.actorId,
      auditStatus: 'ok' satisfies AuditStatus,
      evidence: {
        eventId: params.eventId,
        messageId: params.messageId ?? null,
        channel: params.channel,
        direction: params.direction
      },
      ...(params.attachments.length > 0 ? { attachments: params.attachments } : {})
    },
    { merge: true }
  );

  await batch.commit();
}

export async function markEventForwardedAdmin(
  db: Firestore,
  contactId: string,
  eventId: string,
  nowMs = Date.now()
): Promise<void> {
  await db
    .collection('contacts')
    .doc(contactId)
    .collection('wa_events')
    .doc(eventId)
    .set(
      {
        status: 'forwarded' satisfies WaEventStatus,
        n8nForwardedAtMs: nowMs,
        updatedAt: nowMs
      },
      { merge: true }
    );
}

/**
 * Acumula mensajes entrantes en `eva_debounce/{contactId}` de forma idempotente por `eventId`.
 */
export async function appendEvaDebounceAdmin(
  db: Firestore,
  params: {
    contactId: string;
    eventId: string;
    text: string;
    timestampMs: number;
    conversationId?: string;
    nowMs?: number;
  }
): Promise<{ firstEventMs: number; latestEventMs: number; pendingCount: number }> {
  const nowMs = params.nowMs ?? Date.now();
  const ref = db.collection('eva_debounce').doc(params.contactId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? ((snap.data() || {}) as Record<string, unknown>) : {};
    const existingIds = Array.isArray(existing.pendingEventIds)
      ? (existing.pendingEventIds as string[])
      : [];
    const existingTexts = Array.isArray(existing.pendingTexts)
      ? (existing.pendingTexts as string[])
      : [];

    const firstEventMs =
      typeof existing.firstEventMs === 'number' && existing.firstEventMs > 0
        ? Math.min(existing.firstEventMs, params.timestampMs)
        : params.timestampMs;
    const latestEventMs =
      typeof existing.latestEventMs === 'number' && existing.latestEventMs > 0
        ? Math.max(existing.latestEventMs, params.timestampMs)
        : params.timestampMs;

    if (existingIds.includes(params.eventId)) {
      return {
        firstEventMs,
        latestEventMs,
        pendingCount: existingTexts.length
      };
    }

    const nextIds = [...existingIds, params.eventId];
    const nextTexts = params.text.trim() ? [...existingTexts, params.text.trim()] : existingTexts;

    tx.set(
      ref,
      {
        contactId: params.contactId,
        conversationId: params.conversationId ?? existing.conversationId ?? null,
        firstEventMs,
        latestEventMs,
        pendingEventIds: nextIds,
        pendingTexts: nextTexts,
        updatedAt: nowMs
      },
      { merge: true }
    );

    return {
      firstEventMs,
      latestEventMs,
      pendingCount: nextTexts.length
    };
  });
}
