import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Contact, WaEvent } from '$lib/types';
import type { RawIncomingMedia } from '$lib/server/waEventsAdmin';
import { buildSingleCopilotoCandidate } from '$lib/functions/copilotoPlanner';
import { buildFallbackCopilotoCard, summarizeContactBinnacles } from '$lib/functions/copilotoAnalyzer';

type AuditStatus = NonNullable<WaEvent['auditStatus']>;
type WaAdAttribution = NonNullable<Contact['waAdAttribution']>;

export const PUBLIC_ID_REGEX = /\b((?:MH|EB)-[A-Z0-9][A-Z0-9-]*)\b/i;
export const SERVICE_WINDOW_MS = 24 * 3600_000;
export const FREE_ENTRY_WINDOW_MS = 72 * 3600_000;
export const EVA_HUMAN_PAUSE_MS = 24 * 3600_000;
export const EVA_SENDING_RACE_MS = 15_000;

export interface ParsedReferral {
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  headline?: string;
  body?: string;
  ctwaClid?: string;
  adId?: string;
  adName?: string;
  campaignId?: string;
  campaignName?: string;
  adSetName?: string;
}

export interface ParsedInboundEvent {
  kind: 'message' | 'ignored';
  reason?: string;
  source: 'zernio' | 'meta' | 'legacy';
  direction: 'inbound' | 'outbound';
  isEcho: boolean;
  phone: string;
  profileName?: string;
  text: string;
  messageId?: string;
  conversationId?: string;
  timestampMs: number;
  referral?: ParsedReferral;
  mediaItems: RawIncomingMedia[];
}

export function normalizeTimestampMs(raw: unknown, fallbackMs = Date.now()): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

export function normalizePhoneLast10(raw: string | undefined | null): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

export function buildPhoneVariants(raw: string | undefined | null): string[] {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return [];
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const variants = new Set<string>([
    digits,
    last10,
    `52${last10}`,
    `521${last10}`,
    `+52${last10}`,
    `+521${last10}`
  ]);
  return Array.from(variants).filter(Boolean);
}

/**
 * Verifica firma HMAC-SHA256 de Zernio (`X-Zernio-Signature`) usando comparación en tiempo constante.
 */
export function verifyZernioSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string | undefined
): boolean {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return false;
  const rawSig = signatureHeader?.trim();
  if (!rawSig) return false;

  const providedHex = rawSig.replace(/^sha256=/i, '').trim().toLowerCase();
  const expectedHex = createHmac('sha256', cleanSecret)
    .update(rawBody, 'utf8')
    .digest('hex')
    .toLowerCase();

  if (providedHex.length !== expectedHex.length) return false;
  try {
    return timingSafeEqual(
      Buffer.from(providedHex, 'utf8'),
      Buffer.from(expectedHex, 'utf8')
    );
  } catch {
    return false;
  }
}

function extractReferralFromAny(
  referralRaw: Record<string, unknown> | undefined,
  adRaw: Record<string, unknown> | undefined,
  topCtwaClid?: unknown
): ParsedReferral | undefined {
  const ctwaClid =
    String(
      referralRaw?.ctwa_clid ||
        referralRaw?.ctwaClid ||
        topCtwaClid ||
        ''
    ).trim() || undefined;

  if (!referralRaw && !adRaw && !ctwaClid) return undefined;

  return {
    sourceType: referralRaw?.source_type ? String(referralRaw.source_type) : undefined,
    sourceId: referralRaw?.source_id ? String(referralRaw.source_id) : undefined,
    sourceUrl: referralRaw?.source_url ? String(referralRaw.source_url) : undefined,
    headline: referralRaw?.headline ? String(referralRaw.headline) : undefined,
    body: referralRaw?.body ? String(referralRaw.body) : undefined,
    ctwaClid,
    adId: adRaw?.adId ? String(adRaw.adId) : undefined,
    adName: adRaw?.name ? String(adRaw.name) : undefined,
    campaignId: adRaw?.campaignId ? String(adRaw.campaignId) : undefined,
    campaignName: adRaw?.campaignName ? String(adRaw.campaignName) : undefined,
    adSetName: adRaw?.adSetName ? String(adRaw.adSetName) : undefined
  };
}

export function hasValidReferral(referral: ParsedReferral | undefined): boolean {
  if (!referral) return false;
  return Boolean(
    referral.ctwaClid ||
      referral.sourceId ||
      referral.sourceUrl ||
      referral.headline ||
      referral.adId
  );
}

function extractZernioMedia(msg: Record<string, unknown>): RawIncomingMedia[] {
  const items: RawIncomingMedia[] = [];
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const rec = att as Record<string, unknown>;
    const url = String(rec.url || rec.mediaUrl || '').trim();
    if (!url) continue;
    items.push({
      url,
      mimeType: rec.mimeType ? String(rec.mimeType) : undefined,
      filename: rec.filename ? String(rec.filename) : undefined,
      caption: rec.caption ? String(rec.caption) : undefined
    });
  }
  const singleUrl = String(msg.mediaUrl || '').trim();
  if (singleUrl && !items.some((i) => i.url === singleUrl)) {
    items.push({
      url: singleUrl,
      mimeType: msg.mimeType ? String(msg.mimeType) : undefined,
      caption: msg.caption ? String(msg.caption) : undefined
    });
  }
  return items;
}

function extractMetaText(msg: Record<string, unknown>): string {
  const textObj = msg.text as Record<string, unknown> | string | undefined;
  if (typeof textObj === 'string') return textObj;
  if (textObj && typeof textObj.body === 'string') return textObj.body;
  const button = msg.button as Record<string, unknown> | undefined;
  if (button && typeof button.text === 'string') return button.text;
  const interactive = msg.interactive as Record<string, unknown> | undefined;
  const reply = (interactive?.button_reply || interactive?.list_reply) as
    | Record<string, unknown>
    | undefined;
  if (reply && typeof reply.title === 'string') return reply.title;
  const type = String(msg.type || '');
  const media = msg[type] as Record<string, unknown> | undefined;
  if (media && typeof media.caption === 'string') return media.caption;
  return '';
}

export function parseInboundWebhookPayload(
  payload: Record<string, unknown>,
  nowMs = Date.now()
): ParsedInboundEvent[] {
  // 1. Zernio webhook format
  if (typeof payload.event === 'string') {
    const eventName = payload.event.trim();
    if (
      eventName === 'message.delivered' ||
      eventName === 'message.read' ||
      eventName === 'status' ||
      (eventName.startsWith('message.') &&
        eventName !== 'message.received' &&
        eventName !== 'message.sent')
    ) {
      return [
        {
          kind: 'ignored',
          reason: `zernio_noise_${eventName}`,
          source: 'zernio',
          direction: 'outbound',
          isEcho: false,
          phone: '',
          text: '',
          timestampMs: nowMs,
          mediaItems: []
        }
      ];
    }

    const data = (payload.data && typeof payload.data === 'object'
      ? payload.data
      : payload) as Record<string, unknown>;
    const msg = ((data.message && typeof data.message === 'object' ? data.message : data) ||
      {}) as Record<string, unknown>;
    const conv = ((data.conversation && typeof data.conversation === 'object'
      ? data.conversation
      : payload.conversation) || {}) as Record<string, unknown>;
    const metadata = ((data.metadata && typeof data.metadata === 'object'
      ? data.metadata
      : payload.metadata) || {}) as Record<string, unknown>;

    const sender = (
      msg.sender && typeof msg.sender === 'object'
        ? msg.sender
        : data.sender && typeof data.sender === 'object'
          ? data.sender
          : payload.sender && typeof payload.sender === 'object'
            ? payload.sender
            : {}
    ) as Record<string, unknown>;
    const recipient = (
      msg.recipient && typeof msg.recipient === 'object' ? msg.recipient : {}
    ) as Record<string, unknown>;
    const msgMeta = (
      msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {}
    ) as Record<string, unknown>;

    const msgDir = String(msg.direction || '').trim().toLowerCase();
    const isSentEcho = eventName === 'message.sent' || msgDir === 'outbound' || msgDir === 'outgoing';

    if (isSentEcho) {
      const sentVia = String(msg.sentVia || '').trim().toLowerCase();
      if (
        sentVia &&
        ['api', 'workflow', 'broadcast', 'sequence', 'comment_automation', 'bulk-api'].includes(
          sentVia
        )
      ) {
        return [
          {
            kind: 'ignored',
            reason: `zernio_non_human_outbound_${sentVia}`,
            source: 'zernio',
            direction: 'outbound',
            isEcho: false,
            phone: '',
            text: '',
            timestampMs: nowMs,
            mediaItems: []
          }
        ];
      }
    }

    const direction: 'inbound' | 'outbound' = isSentEcho ? 'outbound' : 'inbound';
    const phone = isSentEcho
      ? String(
          recipient.phoneNumber ||
            recipient.id ||
            msg.to ||
            conv.participantPhone ||
            conv.participantId ||
            (typeof msg.recipient === 'string' ? msg.recipient : '') ||
            ''
        ).trim()
      : String(
          sender.phoneNumber ||
            sender.id ||
            msg.from ||
            conv.participantPhone ||
            conv.participantId ||
            ''
        ).trim();

    const textObj = msg.text as Record<string, unknown> | string | undefined;
    const text =
      typeof textObj === 'string'
        ? textObj
        : typeof textObj?.body === 'string'
          ? textObj.body
          : String(msg.caption || msg.body || '').trim();

    const convMeta = (
      conv.metadata && typeof conv.metadata === 'object' ? conv.metadata : {}
    ) as Record<string, unknown>;
    const convFallbackReferral =
      convMeta.ctwa_clid || convMeta.ctwa_source_id || convMeta.ctwa_headline
        ? {
            source_type: convMeta.ctwa_clid ? 'ad' : undefined,
            source_id: convMeta.ctwa_source_id,
            headline: convMeta.ctwa_headline,
            ctwa_clid: convMeta.ctwa_clid
          }
        : undefined;

    const referral = extractReferralFromAny(
      (msgMeta.referral ||
        metadata.referral ||
        msg.referral ||
        payload.referral ||
        convFallbackReferral) as Record<string, unknown> | undefined,
      (msgMeta.ad || metadata.ad) as Record<string, unknown> | undefined,
      msgMeta.ctwa_clid ?? metadata.ctwa_clid ?? convMeta.ctwa_clid
    );

    const profileName = String(sender.name || conv.participantName || '').trim() || undefined;
    const messageId =
      String(msg.platformMessageId || msg.id || payload.messageId || payload.id || '').trim() ||
      undefined;
    const conversationId =
      String(conv.id || data.conversationId || payload.conversationId || '').trim() || undefined;

    return [
      {
        kind: 'message',
        source: 'zernio',
        direction,
        isEcho: isSentEcho,
        phone,
        profileName,
        text,
        messageId,
        conversationId,
        timestampMs: normalizeTimestampMs(
          msg.sentAt || msg.timestamp || data.timestamp || payload.timestamp,
          nowMs
        ),
        referral,
        mediaItems: extractZernioMedia(msg)
      }
    ];
  }

  // 2. Meta Cloud API webhook format
  if (Array.isArray(payload.entry)) {
    const events: ParsedInboundEvent[] = [];
    for (const entry of payload.entry) {
      if (!entry || typeof entry !== 'object') continue;
      const changes = Array.isArray((entry as Record<string, unknown>).changes)
        ? ((entry as Record<string, unknown>).changes as Record<string, unknown>[])
        : [];

      for (const change of changes) {
        const field = String(change.field || '');
        const value = (change.value && typeof change.value === 'object'
          ? change.value
          : {}) as Record<string, unknown>;

        if (field === 'smb_message_echoes' && Array.isArray(value.message_echoes)) {
          for (const echo of value.message_echoes as Record<string, unknown>[]) {
            events.push({
              kind: 'message',
              source: 'meta',
              direction: 'outbound',
              isEcho: true,
              phone: String(echo.to || '').trim(),
              text: extractMetaText(echo),
              messageId: echo.id ? String(echo.id) : undefined,
              timestampMs: normalizeTimestampMs(echo.timestamp, nowMs),
              mediaItems: []
            });
          }
          continue;
        }

        if (Array.isArray(value.messages) && value.messages.length > 0) {
          const contacts = Array.isArray(value.contacts)
            ? (value.contacts as Record<string, unknown>[])
            : [];
          const profile = contacts[0]?.profile as Record<string, unknown> | undefined;
          const profileName = profile?.name ? String(profile.name) : undefined;

          for (const msg of value.messages as Record<string, unknown>[]) {
            const referral = extractReferralFromAny(
              msg.referral as Record<string, unknown> | undefined,
              undefined
            );
            events.push({
              kind: 'message',
              source: 'meta',
              direction: 'inbound',
              isEcho: false,
              phone: String(msg.from || '').trim(),
              profileName,
              text: extractMetaText(msg),
              messageId: msg.id ? String(msg.id) : undefined,
              timestampMs: normalizeTimestampMs(msg.timestamp, nowMs),
              referral,
              mediaItems: []
            });
          }
          continue;
        }

        if (Array.isArray(value.statuses) && value.statuses.length > 0) {
          events.push({
            kind: 'ignored',
            reason: 'meta_status_noise',
            source: 'meta',
            direction: 'outbound',
            isEcho: false,
            phone: '',
            text: '',
            timestampMs: nowMs,
            mediaItems: []
          });
        }
      }
    }
    return events;
  }

  // 3. Legacy direct JSON payload
  if (payload.phone) {
    const dir = payload.direction === 'outbound' ? 'outbound' : 'inbound';
    return [
      {
        kind: 'message',
        source: 'legacy',
        direction: dir,
        isEcho: dir === 'outbound',
        phone: String(payload.phone || '').trim(),
        profileName: payload.name ? String(payload.name) : undefined,
        text: String(payload.text || '').trim(),
        messageId: payload.messageId ? String(payload.messageId) : undefined,
        timestampMs: normalizeTimestampMs(payload.timestamp, nowMs),
        mediaItems: []
      }
    ];
  }

  return [];
}

export interface ContactCandidate {
  id: string;
  data: Partial<Contact> & Record<string, unknown>;
}

export function pickBestContactMatch(candidates: ContactCandidate[]): {
  contact: ContactCandidate | null;
  hasDuplicates: boolean;
  auditStatus: AuditStatus | undefined;
} {
  if (candidates.length === 0) {
    return { contact: null, hasDuplicates: false, auditStatus: undefined };
  }
  const sorted = [...candidates].sort((a, b) => {
    const aActive = a.data.isActive !== false ? 1 : 0;
    const bActive = b.data.isActive !== false ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const aTs = Number(a.data.lastResponse || a.data.lastContact || a.data.createdAt || 0);
    const bTs = Number(b.data.lastResponse || b.data.lastContact || b.data.createdAt || 0);
    return bTs - aTs;
  });

  const hasDuplicates = candidates.length > 1;
  return {
    contact: sorted[0],
    hasDuplicates,
    auditStatus: hasDuplicates ? 'needs_review' : undefined
  };
}

export function shouldAutoCreateContact(params: {
  direction: 'inbound' | 'outbound';
  text: string;
  referral?: ParsedReferral;
  autoCreateAllUnknown?: boolean;
}): {
  create: boolean;
  reason: 'ad_referral' | 'public_id' | 'auto_create_all' | 'ignored';
  matchedPublicId?: string;
} {
  if (params.direction !== 'inbound') {
    return { create: false, reason: 'ignored' };
  }
  if (hasValidReferral(params.referral)) {
    return { create: true, reason: 'ad_referral' };
  }
  const match = params.text.match(PUBLIC_ID_REGEX);
  if (match?.[1]) {
    return { create: true, reason: 'public_id', matchedPublicId: match[1].toUpperCase() };
  }
  if (params.autoCreateAllUnknown) {
    return { create: true, reason: 'auto_create_all' };
  }
  return { create: false, reason: 'ignored' };
}

export function evaluateEchoOrigin(params: {
  ledgerExists: boolean;
  evaSendingAtMs?: number;
  timestampMs: number;
}): { isHumanEcho: boolean; reason: string } {
  if (params.ledgerExists) {
    return { isHumanEcho: false, reason: 'outbound_ledger' };
  }
  if (
    typeof params.evaSendingAtMs === 'number' &&
    params.evaSendingAtMs > 0 &&
    Math.abs(params.timestampMs - params.evaSendingAtMs) <= EVA_SENDING_RACE_MS
  ) {
    return { isHumanEcho: false, reason: 'eva_sending_race_guard' };
  }
  return { isHumanEcho: true, reason: 'human_mobile_echo' };
}

export function buildInboundContactPatch(params: {
  existing: Partial<Contact> & Record<string, unknown>;
  event: ParsedInboundEvent;
  phoneLast10: string;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    lastResponse: params.event.timestampMs,
    waServiceWindowUntilMs: params.event.timestampMs + SERVICE_WINDOW_MS
  };

  if (!params.existing.phoneLast10 && params.phoneLast10) {
    patch.phoneLast10 = params.phoneLast10;
  }
  if (params.event.conversationId) {
    patch.waConversationId = params.event.conversationId;
  }

  if (hasValidReferral(params.event.referral)) {
    const r = params.event.referral!;
    const attribution: WaAdAttribution = {
      sourceType: r.sourceType || 'ad',
      sourceId: r.sourceId || r.adId,
      sourceUrl: r.sourceUrl,
      headline: r.headline,
      body: r.body,
      ctwaClid: r.ctwaClid,
      campaignId: r.campaignId,
      campaignName: r.campaignName,
      adSetName: r.adSetName,
      capturedAtMs: params.event.timestampMs
    };
    patch.waLastAdEntryMs = params.event.timestampMs;
    patch.waAdAttribution = attribution;
  }

  return patch;
}

export function buildHumanEchoContactPatch(params: {
  existing: Partial<Contact> & Record<string, unknown>;
  timestampMs: number;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    lastContact: params.timestampMs,
    evaPausedUntilMs: params.timestampMs + EVA_HUMAN_PAUSE_MS,
    evaTurnCount: 0
  };

  const lastAdEntryMs = Number(params.existing.waLastAdEntryMs || 0);
  if (lastAdEntryMs > 0 && params.timestampMs - lastAdEntryMs <= SERVICE_WINDOW_MS) {
    patch.waFreeEntryWindowUntilMs = lastAdEntryMs + FREE_ENTRY_WINDOW_MS;
  }

  return patch;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

/**
 * Calcula las 10:00 AM del siguiente día hábil en hora `America/Chihuahua`
 * (independiente de que Vercel corra en UTC). Vie -> Lun, Sáb -> Lun, Dom–Jue -> +1 día.
 */
export function getNextBusinessDayChihuahua10AmMs(baseMs = Date.now()): {
  endTaskMs: number;
  runDate: string;
} {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chihuahua',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short'
  }).formatToParts(new Date(baseMs));

  const getPart = (type: string) => dateParts.find((p) => p.type === type)?.value || '';
  const year = Number(getPart('year'));
  const month = Number(getPart('month'));
  const day = Number(getPart('day'));
  const weekday = WEEKDAY_MAP[getPart('weekday')] ?? 1;

  const daysToAdd = weekday === 5 ? 3 : weekday === 6 ? 2 : 1;
  const targetUtcDate = new Date(Date.UTC(year, month - 1, day + daysToAdd));
  const ty = targetUtcDate.getUTCFullYear();
  const tm = targetUtcDate.getUTCMonth() + 1;
  const td = targetUtcDate.getUTCDate();
  const runDate = `${ty}-${String(tm).padStart(2, '0')}-${String(td).padStart(2, '0')}`;

  // Obtener offset real de America/Chihuahua en la fecha objetivo (mediodía UTC como pivote)
  const noonUtcMs = Date.UTC(ty, tm - 1, td, 12, 0, 0);
  const timeParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chihuahua',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(noonUtcMs));
  let chHour = Number(timeParts.find((p) => p.type === 'hour')?.value ?? '6');
  if (chHour === 24) chHour = 0;
  const chMinute = Number(timeParts.find((p) => p.type === 'minute')?.value ?? '0');
  const offsetMinutes = chHour * 60 + chMinute - 12 * 60;

  const endTaskMs = Date.UTC(ty, tm - 1, td, 10, 0, 0) - offsetMinutes * 60_000;
  return { endTaskMs, runDate };
}

/**
 * Construye la tarea automática de seguimiento E1 para el siguiente día hábil
 * usando el mismo esquema `ATAIR Copiloto` de `AddContact.svelte` y un ID determinístico
 * (`auto_wa_e1_{contactId}`) para evitar duplicados en reintentos de webhook.
 */
export function buildAutoInboundFollowUpTodo(params: {
  contactId: string;
  contact: Contact;
  propHint?: string;
  createdAtMs: number;
}): { taskId: string; todo: Record<string, unknown> } {
  const taskId = `auto_wa_e1_${params.contactId}`;
  const { endTaskMs, runDate } = getNextBusinessDayChihuahua10AmMs(params.createdAtMs);
  const contactWithId: Contact = { ...params.contact, id: params.contactId };
  const plazaId = params.contact.plazaId || 'chihuahua';
  const associatedId = params.contact.associatedId ?? null;

  const candidate = buildSingleCopilotoCandidate(contactWithId, [], {
    baseUrl: 'https://matchhome.vercel.app',
    propHint: params.propHint || ''
  });

  if (candidate) {
    const summary = summarizeContactBinnacles([], candidate);
    const card = buildFallbackCopilotoCard(candidate, summary);
    return {
      taskId,
      todo: {
        id: taskId,
        task: card.taskTitle,
        endTask: endTaskMs,
        timeTask: '10:00',
        timeString: '10:00',
        notes: card.objective,
        isCompleted: false,
        createdAt: params.createdAtMs,
        contactId: params.contactId,
        type: 'ATAIR Copiloto',
        source: 'atair_copiloto',
        user: '',
        recurrence: 'NONE',
        completedAt: null,
        plazaId,
        associatedId,
        actorType: 'system',
        actorId: 'zernio_inbound',
        copilotoMeta: {
          contactId: card.contactId,
          fullName: card.fullName,
          telephon: card.telephon,
          stage: card.stage,
          priority: card.priority,
          isE1Over10Days: card.isE1Over10Days ?? false,
          ...(card.e1Step ? { e1Step: card.e1Step } : {}),
          ...(card.e2Step ? { e2Step: card.e2Step } : {}),
          missingProfileFields: card.missingProfileFields || [],
          askIfSellingProperty: card.askIfSellingProperty ?? false,
          isColdOver180Days: card.isColdOver180Days ?? false,
          ...(card.coldStep ? { coldStep: card.coldStep } : {}),
          repliedToStep1: card.repliedToStep1 ?? false,
          daysSinceLastTouch: card.daysSinceLastTouch ?? 0,
          runDate,
          action: card.action,
          objective: card.objective,
          why: card.why,
          recommendedExecution: card.recommendedExecution,
          whatsappDraft: card.whatsappDraft,
          suggestedStageChange: card.suggestedStageChange,
          propertyIds: card.propertyIds || [],
          propertyLinks: card.propertyLinks || [],
          e3FormUrl: card.e3FormUrl || '',
          callsWithoutReply: card.callsWithoutReply || 0,
          propertySendsWithoutReply: card.propertySendsWithoutReply || 0,
          proposedClose: false
        }
      }
    };
  }

  const fullName = `${params.contact.name || ''} ${params.contact.lastname || ''}`.trim() || 'Lead WhatsApp';
  return {
    taskId,
    todo: {
      id: taskId,
      task: `Seguimiento: ${fullName}`,
      endTask: endTaskMs,
      timeTask: '10:00',
      timeString: '10:00',
      notes: [
        'Seguimiento inicial de lead automático WhatsApp / Meta Ads.',
        `Teléfono: ${params.contact.telephon || 'Sin teléfono'}`,
        params.propHint ? `Propiedad de interés: ${params.propHint}` : ''
      ]
        .filter(Boolean)
        .join('\n'),
      isCompleted: false,
      createdAt: params.createdAtMs,
      contactId: params.contactId,
      type: 'Seguimiento Etapa 1',
      source: 'atair_copiloto',
      user: '',
      recurrence: 'NONE',
      completedAt: null,
      plazaId,
      associatedId,
      actorType: 'system',
      actorId: 'zernio_inbound'
    }
  };
}
