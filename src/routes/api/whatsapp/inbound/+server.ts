import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { Contact } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
  appendEvaDebounceAdmin,
  buildWaEventId,
  finalizeInboundOutboxAndBinnacle,
  markEventForwardedAdmin,
  runInboundOutboxTransaction,
  stageAdminWaMedia
} from '$lib/server/waEventsAdmin';
import {
  buildAutoInboundFollowUpTodo,
  buildHumanEchoContactPatch,
  buildInboundContactPatch,
  buildPhoneVariants,
  evaluateEchoOrigin,
  hasValidReferral,
  normalizePhoneLast10,
  parseInboundWebhookPayload,
  pickBestContactMatch,
  SERVICE_WINDOW_MS,
  shouldAutoCreateContact,
  verifyZernioSignature,
  type ContactCandidate
} from '$lib/server/waInboundCore';

export const GET: RequestHandler = async ({ url }) => {
  const verifyToken = env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  if (!verifyToken) {
    return new Response('Webhook verify token not configured', { status: 503 });
  }

  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge') || '';

  if (mode === 'subscribe' && token === verifyToken) {
    return new Response(challenge, { status: 200 });
  }

  return new Response('Forbidden', { status: 403 });
};

export const POST: RequestHandler = async ({ request }) => {
  const rawBody = await request.text();

  const zernioSecret = env.ZERNIO_WEBHOOK_SECRET?.trim();
  const internalSecret = env.ATAIR_INTERNAL_API_SECRET?.trim();
  const providedInternal = request.headers.get('x-internal-secret')?.trim();
  const isInternalAuthorized = Boolean(internalSecret && providedInternal === internalSecret);

  if (zernioSecret && !isInternalAuthorized) {
    const signature = request.headers.get('x-zernio-signature');
    if (!verifyZernioSignature(rawBody, signature, zernioSecret)) {
      return json({ ok: false, error: 'Invalid webhook signature' }, { status: 401 });
    }
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
  }

  const eventLabel = String(payload.event || (Array.isArray(payload.entry) ? 'meta' : 'legacy'));
  const events = parseInboundWebhookPayload(payload);
  if (events.length === 0) {
    console.info(`[WA Inbound] event=${eventLabel} msgs=0 processed=0 ignored=0 skippedNoPhone=0 skippedNoContact=0`);
    return json({ ok: true, processed: 0, ignored: 0 });
  }

  const messageEvents = events.filter((e) => e.kind === 'message');
  const ignoredCount = events.length - messageEvents.length;

  if (messageEvents.length === 0) {
    console.info(`[WA Inbound] event=${eventLabel} msgs=0 processed=0 ignored=${ignoredCount} skippedNoPhone=0 skippedNoContact=0`);
    return json({ ok: true, processed: 0, ignored: ignoredCount });
  }

  const admin = getFirebaseAdmin();
  if (!admin) {
    return json({ ok: false, error: 'Firebase Admin not configured' }, { status: 503 });
  }

  const n8nUrl = env.N8N_EVA_WEBHOOK_URL?.trim();
  const autoCreateAllUnknown = env.WA_AUTO_CREATE_ALL_UNKNOWN === 'true';
  let processed = 0;
  let skippedNoPhone = 0;
  let skippedNoContact = 0;

  for (const event of messageEvents) {
    if (!event.phone) {
      skippedNoPhone += 1;
      continue;
    }

    const phoneLast10 = normalizePhoneLast10(event.phone);
    const variants = buildPhoneVariants(event.phone);

    const candidatesMap = new Map<string, ContactCandidate>();

    if (phoneLast10) {
      const byLast10 = await admin.db
        .collection('contacts')
        .where('phoneLast10', '==', phoneLast10)
        .limit(10)
        .get();
      for (const docSnap of byLast10.docs) {
        candidatesMap.set(docSnap.id, { id: docSnap.id, data: docSnap.data() });
      }
    }

    if (candidatesMap.size === 0 && variants.length > 0) {
      const byPhone = await admin.db
        .collection('contacts')
        .where('phone', 'in', variants.slice(0, 10))
        .limit(10)
        .get();
      for (const docSnap of byPhone.docs) {
        candidatesMap.set(docSnap.id, { id: docSnap.id, data: docSnap.data() });
      }
    }

    const match = pickBestContactMatch(Array.from(candidatesMap.values()));
    let contactId = match.contact?.id;
    let existingData = match.contact?.data ?? {};

    if (!contactId) {
      const decision = shouldAutoCreateContact({
        direction: event.direction,
        text: event.text,
        referral: event.referral,
        autoCreateAllUnknown
      });

      if (!decision.create) {
        skippedNoContact += 1;
        continue;
      }

      const newRef = admin.db.collection('contacts').doc();
      const newContact: Record<string, unknown> = {
        name: event.profileName || 'Lead WhatsApp',
        phone: phoneLast10 || event.phone,
        telephon: phoneLast10 || event.phone,
        phoneLast10,
        contactStatus: 'E1',
        contactStage: 'Etapa 1 · Primer Contacto',
        typeContact: 'Comprador',
        selecMC: decision.reason === 'ad_referral' ? 'Meta Ads' : 'WhatsApp',
        contactOrigin: decision.reason === 'ad_referral' ? 'Meta Ads' : 'WhatsApp',
        locaProperty: [],
        tagsProperty: [],
        sendedProperties: [],
        createdAt: event.timestampMs,
        lastResponse: event.timestampMs,
        waServiceWindowUntilMs: event.timestampMs + SERVICE_WINDOW_MS,
        waConversationId: event.conversationId ?? null,
        plazaId: 'chihuahua',
        associatedId: null,
        isActive: true,
        notes: ''
      };

      if (decision.matchedPublicId) {
        newContact.matchedPublicId = decision.matchedPublicId;
        newContact.propCont = decision.matchedPublicId;
      }

      if (hasValidReferral(event.referral)) {
        const r = event.referral!;
        newContact.waLastAdEntryMs = event.timestampMs;
        newContact.waAdAttribution = {
          sourceType: r.sourceType,
          sourceId: r.sourceId,
          sourceUrl: r.sourceUrl,
          headline: r.headline,
          body: r.body,
          ctwaClid: r.ctwaClid,
          adId: r.adId,
          adName: r.adName,
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          adSetName: r.adSetName,
          capturedAtMs: event.timestampMs
        };
      }

      await newRef.set(newContact);
      contactId = newRef.id;
      existingData = newContact;

      // Crear tarea automática Copiloto para el siguiente día hábil (10:00 AM Chihuahua, idempotente)
      const { taskId, todo } = buildAutoInboundFollowUpTodo({
        contactId,
        contact: newContact as unknown as Contact,
        propHint: decision.matchedPublicId || event.referral?.headline || '',
        createdAtMs: event.timestampMs
      });
      await admin.db
        .collection('todos')
        .doc(taskId)
        .set(todo, { merge: true })
        .catch((err) =>
          console.warn(`[WA Inbound] Error creando tarea automática E1 (${taskId}):`, err)
        );
    }

    if (event.isEcho) {
      let ledgerExists = false;
      if (event.messageId) {
        const ledgerSnap = await admin.db
          .collection('wa_outbound_ledger')
          .doc(event.messageId)
          .get();
        ledgerExists = ledgerSnap.exists;
      }

      const echoEval = evaluateEchoOrigin({
        ledgerExists,
        evaSendingAtMs: Number(existingData.evaSendingAtMs || 0),
        timestampMs: event.timestampMs
      });

      if (!echoEval.isHumanEcho) {
        continue;
      }

      const eventId = buildWaEventId('outbound', event.messageId, event.timestampMs, contactId);
      const outbox = await runInboundOutboxTransaction(admin.db, {
        contactId,
        eventId,
        direction: 'outbound',
        channel: 'whatsapp_echo',
        text: event.text,
        timestampMs: event.timestampMs,
        messageId: event.messageId,
        conversationId: event.conversationId,
        rawSource: event.source,
        n8nForwardRequired: false,
        actorType: 'human',
        actorId: 'mobile_app',
        auditStatus: match.auditStatus ?? 'ok'
      });

      if (outbox.action === 'already_done' || outbox.action === 'in_flight') {
        continue;
      }

      const echoPatch = buildHumanEchoContactPatch({
        existing: existingData,
        timestampMs: event.timestampMs
      });
      await admin.db.collection('contacts').doc(contactId).set(echoPatch, { merge: true });

      await finalizeInboundOutboxAndBinnacle(admin.db, {
        contactId,
        eventId,
        text: event.text,
        timestampMs: event.timestampMs,
        direction: 'outbound',
        channel: 'whatsapp_echo',
        messageId: event.messageId,
        attachments: [],
        n8nForwardRequired: false,
        actorType: 'human',
        actorId: 'mobile_app',
        action: 'whatsapp_human_echo',
        comment: event.text || '[Mensaje enviado desde WhatsApp móvil]'
      });

      processed += 1;
      continue;
    }

    // Inbound message flow
    const eventId = buildWaEventId('inbound', event.messageId, event.timestampMs, contactId);
    const n8nRequired = Boolean(n8nUrl);

    const outbox = await runInboundOutboxTransaction(admin.db, {
      contactId,
      eventId,
      direction: 'inbound',
      channel: 'whatsapp_api',
      text: event.text,
      timestampMs: event.timestampMs,
      messageId: event.messageId,
      conversationId: event.conversationId,
      rawSource: event.source,
      n8nForwardRequired: n8nRequired,
      actorType: 'system',
      actorId: 'zernio_inbound',
      auditStatus: match.auditStatus ?? 'ok'
    });

    if (outbox.action === 'already_done' || outbox.action === 'in_flight') {
      continue;
    }

    if (outbox.action === 'acquired') {
      const attachments = await stageAdminWaMedia(admin.bucket, {
        contactId,
        eventId,
        mediaItems: event.mediaItems,
        zernioApiKey: env.ZERNIO_API_KEY,
        metaAccessToken: env.META_ACCESS_TOKEN
      });

      const inboundPatch = buildInboundContactPatch({
        existing: existingData,
        event,
        phoneLast10
      });
      await admin.db.collection('contacts').doc(contactId).set(inboundPatch, { merge: true });

      await finalizeInboundOutboxAndBinnacle(admin.db, {
        contactId,
        eventId,
        text: event.text,
        timestampMs: event.timestampMs,
        direction: 'inbound',
        channel: 'whatsapp_api',
        messageId: event.messageId,
        attachments,
        n8nForwardRequired: n8nRequired,
        actorType: 'system',
        actorId: 'zernio_inbound',
        action: 'whatsapp_inbound',
        comment: event.text || '[Adjunto de WhatsApp]'
      });

      await appendEvaDebounceAdmin(admin.db, {
        contactId,
        eventId,
        text: event.text,
        timestampMs: event.timestampMs,
        conversationId: event.conversationId
      });
    }

    if (n8nRequired && n8nUrl) {
      const forwardHeaders: Record<string, string> = {
        'Content-Type': 'application/json'
      };
      if (internalSecret) {
        forwardHeaders['x-internal-secret'] = internalSecret;
      }

      try {
        const res = await fetch(n8nUrl, {
          method: 'POST',
          headers: forwardHeaders,
          body: JSON.stringify({
            contactId,
            eventId,
            phone: phoneLast10 || event.phone,
            text: event.text,
            timestampMs: event.timestampMs,
            conversationId: event.conversationId ?? null,
            referral: event.referral ?? null
          }),
          signal: AbortSignal.timeout(4000)
        });

        if (!res.ok) {
          console.warn(`[WA Inbound] n8n forward failed status=${res.status}`);
          return json(
            { ok: false, error: 'n8n_forward_failed', status: res.status },
            { status: 502 }
          );
        }

        await markEventForwardedAdmin(admin.db, contactId, eventId);
      } catch (err) {
        console.warn(`[WA Inbound] n8n forward error: ${err instanceof Error ? err.name : 'unknown'}`);
        return json({ ok: false, error: 'n8n_forward_timeout' }, { status: 502 });
      }
    }

    processed += 1;
  }

  console.info(
    `[WA Inbound] event=${eventLabel} msgs=${messageEvents.length} processed=${processed} ignored=${ignoredCount} skippedNoPhone=${skippedNoPhone} skippedNoContact=${skippedNoContact}`
  );
  return json({ ok: true, processed, ignored: ignoredCount });
};
