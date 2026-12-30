import { json, type RequestHandler } from '@sveltejs/kit';
import { waitUntil } from '@vercel/functions';
import { env } from '$env/dynamic/private';
import type { Contact } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
  createOrUpdateIngestJob,
  findActiveTramitesByIdentifiers,
  JOBS_COLLECTION,
  MAX_GEMINI_FILE_BYTES,
  recordHealthHeartbeat,
  stageBytesForTramiteIngest,
  triggerTramiteIngestWorker
} from '$lib/server/tramitesIngestCore';
import {
  buildIdempotentIngestJobId,
  classifyTramiteMatchDecision,
  isSupportedTramiteAttachment,
  resolveIntervinienteMatch
} from '$lib/tramites/tramitesAutoIngestUtils';
import type { TramiteIngestJob } from '$lib/tramites/tramitesIngestUtils';
import type { TramiteBitacoraEntry } from '$lib/tramites/tramiteTypes';
import {
  appendEvaDebounceAdmin,
  buildWaEventId,
  finalizeInboundOutboxAndBinnacle,
  isZernioMediaHost,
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

export const POST: RequestHandler = async ({ request, url }) => {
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

    // 1. Ecos salientes PRIMERO (con guardia !contactId para terceros fuera del CRM)
    if (event.isEcho) {
      if (!contactId) {
        skippedNoContact += 1;
        continue;
      }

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

    // 2. Consulta de trámites activos (ANTES de auto-crear lead E1)
    const matchedTramites = await findActiveTramitesByIdentifiers(admin.db, {
      phoneLast10,
      contactId
    });
    const suppressEvaForTramite = matchedTramites.length >= 1;

    if (suppressEvaForTramite) {
      const decision = classifyTramiteMatchDecision(matchedTramites.map((t) => t.id));
      const interMatch = resolveIntervinienteMatch(matchedTramites[0], { phoneLast10, contactId });
      const senderLabel = interMatch?.nombre || event.profileName || phoneLast10 || event.phone;
      const senderRole = interMatch?.rol || 'otro';
      const supportedMedia = event.mediaItems.filter((m) =>
        isSupportedTramiteAttachment(m.mimeType, m.filename, m.kind)
      );
      const baseMsgId = event.messageId || `${event.timestampMs}_${phoneLast10 || 'wa'}`;

      await recordHealthHeartbeat(
        admin.db,
        'whatsappZernio',
        'ok',
        `Mensaje de trámite recibido (${supportedMedia.length} adjunto(s))`
      );

      if (supportedMedia.length > 0 && decision.action !== 'none') {
        const workerBaseUrl = env.ATAIR_BASE_URL?.trim() || url.origin;

        for (let i = 0; i < supportedMedia.length; i += 1) {
          const item = supportedMedia[i];
          const jobId = buildIdempotentIngestJobId('wa_media', baseMsgId, i);
          const existingJob = await admin.db.collection(JOBS_COLLECTION).doc(jobId).get();
          if (existingJob.exists) {
            const prevStatus = (existingJob.data() as TramiteIngestJob).status;
            if (
              prevStatus === 'ok' ||
              prevStatus === 'queued' ||
              prevStatus === 'processing' ||
              prevStatus === 'needs_review'
            ) {
              continue;
            }
          }

          const nowMs = Date.now();
          try {
            if (!admin.bucket) {
              throw new Error('Firebase Storage no configurado para staging de WhatsApp.');
            }
            const mediaHeaders: Record<string, string> = {};
            if (isZernioMediaHost(item.url)) {
              if (env.ZERNIO_API_KEY?.trim()) {
                mediaHeaders.Authorization = `Bearer ${env.ZERNIO_API_KEY.trim()}`;
              }
            } else if (env.META_ACCESS_TOKEN?.trim()) {
              mediaHeaders.Authorization = `Bearer ${env.META_ACCESS_TOKEN.trim()}`;
            }

            const mediaRes = await fetch(item.url, {
              headers: mediaHeaders,
              signal: AbortSignal.timeout(20_000)
            });
            if (!mediaRes.ok) {
              throw new Error(`No se pudo descargar adjunto de WhatsApp (HTTP ${mediaRes.status}).`);
            }

            const rawBuf = new Uint8Array(await mediaRes.arrayBuffer());
            if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_GEMINI_FILE_BYTES) {
              throw new Error(
                `Adjunto fuera de rango permitido (1B - 25MB): ${Math.round(rawBuf.byteLength / (1024 * 1024))} MB.`
              );
            }

            const mimeType =
              item.mimeType || mediaRes.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
            const fallbackExt = mimeType.includes('pdf')
              ? 'pdf'
              : mimeType.includes('png')
                ? 'png'
                : mimeType.includes('webp')
                  ? 'webp'
                  : 'jpg';
            const fileName = item.filename || `whatsapp_${i + 1}.${fallbackExt}`;

            const staged = await stageBytesForTramiteIngest(admin.bucket, {
              jobId,
              fileName,
              mimeType,
              bytes: rawBuf
            });

            if (decision.action === 'single') {
              await createOrUpdateIngestJob(admin.db, jobId, {
                status: 'queued',
                source: 'whatsapp',
                tramiteId: decision.tramiteId,
                fileName,
                mimeType,
                sizeBytes: staged.sizeBytes,
                stagingPath: staged.stagingPath,
                waConversationId: event.conversationId,
                messageId: event.messageId,
                senderInfo: senderLabel,
                senderRole,
                ...(event.text.trim() ? { rawText: event.text.trim().slice(0, 1500) } : {}),
                createdAt: nowMs
              });

              waitUntil(triggerTramiteIngestWorker(workerBaseUrl, jobId));
            } else {
              await createOrUpdateIngestJob(admin.db, jobId, {
                status: 'needs_review',
                source: 'whatsapp',
                candidateTramiteIds: decision.candidateTramiteIds,
                fileName,
                mimeType,
                sizeBytes: staged.sizeBytes,
                stagingPath: staged.stagingPath,
                waConversationId: event.conversationId,
                messageId: event.messageId,
                senderInfo: senderLabel,
                senderRole,
                iaResumen: `Adjunto WhatsApp ambiguo (${decision.candidateTramiteIds.length} trámites activos).`,
                createdAt: nowMs
              });
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            await createOrUpdateIngestJob(admin.db, jobId, {
              status: 'failed',
              source: 'whatsapp',
              ...(decision.action === 'single'
                ? { tramiteId: decision.tramiteId }
                : { candidateTramiteIds: decision.candidateTramiteIds }),
              fileName: item.filename || `whatsapp_${i + 1}`,
              mimeType: item.mimeType || 'application/octet-stream',
              waConversationId: event.conversationId,
              messageId: event.messageId,
              senderInfo: senderLabel,
              senderRole,
              errorMessage: errMsg.slice(0, 380),
              createdAt: nowMs
            });
          }
        }
      } else if (event.text.trim() && decision.action !== 'none') {
        if (decision.action === 'single') {
          const cleanMsg = baseMsgId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72);
          const bitId = `wa_${cleanMsg}`;
          const bitRef = admin.db
            .collection('tramites')
            .doc(decision.tramiteId)
            .collection('bitacora')
            .doc(bitId);
          const bitSnap = await bitRef.get();
          if (!bitSnap.exists) {
            const entry: TramiteBitacoraEntry = {
              id: bitId,
              tramiteId: decision.tramiteId,
              canal: 'whatsapp',
              direccion: 'inbound',
              autorNombre: senderLabel,
              autorRol: senderRole,
              texto: event.text.trim(),
              timestampMs: event.timestampMs,
              fechaIso: new Date(event.timestampMs).toISOString(),
              ...(event.conversationId ? { waConversationId: event.conversationId } : {}),
              ...(event.messageId ? { messageId: event.messageId } : {}),
              esInterno: false
            };
            await bitRef.set(entry);
          }
        } else {
          const jobId = buildIdempotentIngestJobId('wa_txt', baseMsgId);
          const existingJob = await admin.db.collection(JOBS_COLLECTION).doc(jobId).get();
          if (!existingJob.exists) {
            await createOrUpdateIngestJob(admin.db, jobId, {
              status: 'needs_review',
              source: 'whatsapp',
              candidateTramiteIds: decision.candidateTramiteIds,
              fileName: `Mensaje WhatsApp (${senderLabel.slice(0, 48)})`,
              mimeType: 'text/plain',
              waConversationId: event.conversationId,
              messageId: event.messageId,
              senderInfo: senderLabel,
              senderRole,
              rawText: event.text.trim().slice(0, 2000),
              iaResumen: `Mensaje de texto ambiguo (${decision.candidateTramiteIds.length} trámites activos): ${event.text.trim().slice(0, 140)}`,
              createdAt: Date.now()
            });
          }
        }
      }

      // No crear lead E1 para notarías, valuadores o abogados que no existen en el CRM
      if (!contactId) {
        processed += 1;
        continue;
      }
    }

    // 3. Auto-creación de lead CRM (solo mensajes NO echo y NO trámite)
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

    // 4. Flujo CRM entrante (Eva suprimida automáticamente si el contacto está en trámite activo)
    const eventId = buildWaEventId('inbound', event.messageId, event.timestampMs, contactId);
    const n8nRequired = Boolean(n8nUrl) && !suppressEvaForTramite;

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

      if (!suppressEvaForTramite) {
        await appendEvaDebounceAdmin(admin.db, {
          contactId,
          eventId,
          text: event.text,
          timestampMs: event.timestampMs,
          conversationId: event.conversationId
        });
      }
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
