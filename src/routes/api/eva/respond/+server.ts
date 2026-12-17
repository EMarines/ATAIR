import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { Firestore } from 'firebase-admin/firestore';
import type { Contact, Property } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { normalizeProperty } from '$lib/functions/normalizeProperty';
import { sendZernioMessage } from '$lib/services/whatsapp';
import { sendPushoverAlert, type PushoverNotificationPayload } from '$lib/server/pushover';
import {
	buildEvaSystemPrompt,
	buildFallbackEvaReply,
	buildPropertyGroundingContext,
	buildStructuredHandoffSummary,
	detectHumanHandoffTrigger,
	EVA_HANDOFF_PAUSE_MS,
	EVA_LOCK_LEASE_MS,
	evaluateDebounceWindow,
	evaluatePreFlightBeforeSend,
	evaluateStopOrPauseIntent,
	extractPublicIdFromText,
	isLikelyAutomatedBotMessage,
	resolveAutonomyMode,
	verifyInternalSecret
} from '$lib/server/evaRespondCore';

async function resolveGroundedProperty(
	db: Firestore,
	combinedText: string,
	contact: Partial<Contact> & Record<string, unknown>
): Promise<Partial<Property> | null> {
	let targetPublicId =
		extractPublicIdFromText(combinedText) ||
		(typeof contact.matchedPublicId === 'string' ? contact.matchedPublicId.trim().toUpperCase() : undefined);

	// Fallback a mapeo de anuncio Meta (`ad_property_map/{sourceId}`)
	if (!targetPublicId && contact.waAdAttribution?.sourceId) {
		const mapSnap = await db
			.collection('ad_property_map')
			.doc(String(contact.waAdAttribution.sourceId))
			.get();
		if (mapSnap.exists) {
			const mapData = mapSnap.data() || {};
			if (typeof mapData.propertyId === 'string' && mapData.propertyId.trim()) {
				const propSnap = await db.collection('properties').doc(mapData.propertyId.trim()).get();
				if (propSnap.exists) {
					return normalizeProperty(propSnap.data(), propSnap.id);
				}
			}
			if (typeof mapData.public_id === 'string' && mapData.public_id.trim()) {
				targetPublicId = mapData.public_id.trim().toUpperCase();
			}
		}
	}

	if (!targetPublicId) return null;

	const byPublicId = await db
		.collection('properties')
		.where('public_id', '==', targetPublicId)
		.limit(1)
		.get();
	if (!byPublicId.empty) {
		const docSnap = byPublicId.docs[0];
		return normalizeProperty(docSnap.data(), docSnap.id);
	}

	return null;
}

async function generateEvaReplyWithGemini(params: {
	systemPrompt: string;
	userMessage: string;
	fallbackReply: string;
}): Promise<{ reply: string; modelUsed: string }> {
	const apiKey = (env.GEMINI_API_KEY || env.VITE_GEMINI_API_KEY || '').trim();
	if (!apiKey) {
		return { reply: params.fallbackReply, modelUsed: 'fallback_no_key' };
	}

	const models = ['gemini-2.5-flash-lite', 'gemini-2.0-flash'];
	for (const model of models) {
		try {
			const res = await fetch(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						systemInstruction: { parts: [{ text: params.systemPrompt }] },
						contents: [{ role: 'user', parts: [{ text: params.userMessage }] }],
						generationConfig: {
							temperature: 0.35,
							maxOutputTokens: 220
						}
					}),
					signal: AbortSignal.timeout(9_000)
				}
			);

			if (!res.ok) continue;
			const data = (await res.json()) as Record<string, any>;
			const text = String(
				data?.candidates?.[0]?.content?.parts?.[0]?.text || ''
			).trim();
			if (text) {
				return { reply: text, modelUsed: model };
			}
		} catch {
			// Intentar siguiente modelo o caer a fallback seguro
		}
	}

	return { reply: params.fallbackReply, modelUsed: 'fallback_error' };
}

async function releaseDebounceBatch(
	db: Firestore,
	contactId: string,
	consumedIds: string[],
	nowMs: number
): Promise<void> {
	const ref = db.collection('eva_debounce').doc(contactId);
	await db.runTransaction(async (tx) => {
		const snap = await tx.get(ref);
		if (!snap.exists) return;
		const data = (snap.data() || {}) as Record<string, unknown>;
		const currentIds = Array.isArray(data.pendingEventIds)
			? (data.pendingEventIds as string[])
			: [];
		const currentTexts = Array.isArray(data.pendingTexts)
			? (data.pendingTexts as string[])
			: [];

		const consumedSet = new Set(consumedIds);
		const remainingIds: string[] = [];
		const remainingTexts: string[] = [];

		for (let i = 0; i < currentIds.length; i += 1) {
			if (!consumedSet.has(currentIds[i])) {
				remainingIds.push(currentIds[i]);
				if (typeof currentTexts[i] === 'string') {
					remainingTexts.push(currentTexts[i]);
				}
			}
		}

		tx.set(
			ref,
			{
				pendingEventIds: remainingIds,
				pendingTexts: remainingTexts,
				firstEventMs: remainingIds.length > 0 ? data.firstEventMs ?? nowMs : 0,
				lockUntilMs: 0,
				updatedAt: nowMs
			},
			{ merge: true }
		);
	});
}

export const POST: RequestHandler = async ({ request }) => {
	const expectedSecret = env.ATAIR_INTERNAL_API_SECRET?.trim();
	if (!expectedSecret) {
		return json({ ok: false, error: 'ATAIR_INTERNAL_API_SECRET not configured' }, { status: 503 });
	}

	if (!verifyInternalSecret(request.headers.get('x-internal-secret'), expectedSecret)) {
		return json({ ok: false, error: 'Unauthorized' }, { status: 401 });
	}

	const admin = getFirebaseAdmin();
	if (!admin) {
		return json({ ok: false, error: 'Firebase Admin not configured' }, { status: 503 });
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
	}

	const contactId = String(body.contactId || '').trim();
	const triggerEventId = body.eventId ? String(body.eventId).trim() : undefined;
	if (!contactId) {
		return json({ ok: false, error: 'Missing contactId' }, { status: 400 });
	}

	const nowMs = Date.now();
	const debounceRef = admin.db.collection('eva_debounce').doc(contactId);

	// 1. Transacción atómica de debounce + lock
	const lockResult = await admin.db.runTransaction(async (tx) => {
		const snap = await tx.get(debounceRef);
		if (!snap.exists) {
			return { decision: 'skipped_empty' as const };
		}

		const data = (snap.data() || {}) as Record<string, unknown>;
		const pendingEventIds = Array.isArray(data.pendingEventIds)
			? (data.pendingEventIds as string[])
			: [];
		const pendingTexts = Array.isArray(data.pendingTexts)
			? (data.pendingTexts as string[])
			: [];

		const evalRes = evaluateDebounceWindow({
			triggerEventId,
			firstEventMs: Number(data.firstEventMs || 0),
			latestEventMs: Number(data.latestEventMs || 0),
			pendingEventIds,
			lockUntilMs: Number(data.lockUntilMs || 0),
			nowMs
		});

		if (evalRes.decision !== 'proceed') {
			return evalRes;
		}

		tx.set(
			debounceRef,
			{
				lockUntilMs: nowMs + EVA_LOCK_LEASE_MS,
				updatedAt: nowMs
			},
			{ merge: true }
		);

		return {
			decision: 'proceed' as const,
			hitHardLimit: evalRes.hitHardLimit,
			pendingEventIds,
			pendingTexts,
			conversationId: data.conversationId ? String(data.conversationId) : undefined
		};
	});

	if (lockResult.decision !== 'proceed') {
		return json({
			ok: true,
			status: lockResult.decision,
			...('retryAfterMs' in lockResult ? { retryAfterMs: lockResult.retryAfterMs } : {}),
			...('reason' in lockResult ? { reason: lockResult.reason } : {})
		});
	}

	const consumedIds = lockResult.pendingEventIds;
	const combinedText = lockResult.pendingTexts.join('\n').trim();

	try {
		const [configSnap, contactSnap] = await Promise.all([
			admin.db.collection('system_config').doc('eva_runtime').get(),
			admin.db.collection('contacts').doc(contactId).get()
		]);

		if (!contactSnap.exists) {
			return json({ ok: true, status: 'skipped_missing_contact' });
		}

		const contact = contactSnap.data() as Partial<Contact> & Record<string, unknown>;
		const autonomyMode = resolveAutonomyMode(
			configSnap.exists ? (configSnap.data() as Record<string, unknown>) : null,
			contact
		);

		const contactName = `${contact.name || ''} ${contact.lastname || ''}`.trim() || 'Lead WhatsApp';
		const contactPhone = String(contact.telephon || contact.phone || contact.phoneLast10 || '');
		const contactUrl = `https://atair.vercel.app/contact/${contactId}`;

		// 2. Si un humano ya pausó a Eva, no intervenir
		if (Number(contact.evaPausedUntilMs || 0) > nowMs) {
			return json({ ok: true, status: 'skipped_human_paused', autonomyMode });
		}

		// 3. Filtro anti-bot (contestadoras automáticas)
		if (isLikelyAutomatedBotMessage(combinedText)) {
			return json({ ok: true, status: 'skipped_bot_detected', autonomyMode });
		}

		// 4. Stop / Pause intent -> silencio total + Pushover Priority 0
		const stopCheck = evaluateStopOrPauseIntent(combinedText);
		if (stopCheck.intent === 'stop' || stopCheck.intent === 'pause') {
			const pushoverPayload: PushoverNotificationPayload = {
				title: `ATAIR · Lead pidió ${stopCheck.intent === 'stop' ? 'baja (IN)' : 'pausa (PAU)'}`,
				message: buildStructuredHandoffSummary({
					contactName,
					phone: contactPhone,
					reason: stopCheck.reason,
					combinedText,
					contactId
				}),
				priority: 0,
				url: contactUrl,
				urlTitle: 'Ver ficha en ATAIR'
			};

			await Promise.allSettled([
				admin.db.collection('contacts').doc(contactId).set(
					{
						evaPausedUntilMs: nowMs + EVA_HANDOFF_PAUSE_MS
					},
					{ merge: true }
				),
				admin.db
					.collection('contacts')
					.doc(contactId)
					.collection('binnacles')
					.doc(`eva_stop_${nowMs}`)
					.set({
						date: nowMs,
						createdAt: nowMs,
						action: 'eva_stop_silence',
						comment: `Eva guardó silencio automático (${stopCheck.intent}): ${stopCheck.reason}`,
						actorType: 'agent',
						actorId: 'eva_stop_guard',
						auditStatus: 'ok',
						evidence: JSON.stringify({ intent: stopCheck.intent, combinedText })
					}),
				sendPushoverAlert(pushoverPayload)
			]);

			return json({
				ok: true,
				status: 'stopped_by_lead',
				autonomyMode,
				stopIntent: stopCheck.intent,
				pushover: { shouldNotify: true, ...pushoverPayload }
			});
		}

		// 5. Grounding real L1 + detección de 4 triggers de handoff / tope de 6 turnos
		const groundedProperty = await resolveGroundedProperty(admin.db, combinedText, contact);
		const grounding = buildPropertyGroundingContext({
			property: groundedProperty,
			contact,
			contactId
		});

		const currentTurns = Number(contact.evaTurnCount || 0);
		const handoff = detectHumanHandoffTrigger(combinedText, currentTurns);

		const systemPrompt = buildEvaSystemPrompt({
			contactName,
			grounding,
			handoff
		});
		const fallbackReply = buildFallbackEvaReply({
			contactName,
			grounding,
			handoff
		});

		const { reply, modelUsed } = await generateEvaReplyWithGemini({
			systemPrompt,
			userMessage: combinedText || 'Hola, quiero información.',
			fallbackReply
		});

		const pushoverPayload: PushoverNotificationPayload = handoff.triggered
			? {
					title:
						handoff.reason === 'cita'
							? `🚨 CITA SOLICITADA · ${contactName}`
							: `ATAIR · Atención requerida (${handoff.reason})`,
					message: buildStructuredHandoffSummary({
						contactName,
						phone: contactPhone,
						reason: handoff.label || handoff.reason || 'Handoff',
						combinedText,
						publicId: grounding.publicId,
						contactId
					}),
					priority: handoff.pushoverPriority,
					url: contactUrl,
					urlTitle: 'Abrir contacto en ATAIR'
				}
			: {
					title: `ATAIR · Lead activo (${autonomyMode}): ${contactName}`,
					message: `${buildStructuredHandoffSummary({
						contactName,
						phone: contactPhone,
						reason: autonomyMode === 'autonomous' ? 'Eva respondió automáticamente' : 'Borrador de Eva listo',
						combinedText,
						publicId: grounding.publicId,
						contactId
					})}\nEva: ${reply.slice(0, 180)}`,
					priority: 0,
					url: contactUrl,
					urlTitle: 'Abrir contacto en ATAIR'
				};

		// 6. Modo manual o assisted -> NO envía WhatsApp; guarda borrador auditable y avisa por Pushover
		if (autonomyMode !== 'autonomous') {
			await Promise.allSettled([
				admin.db
					.collection('contacts')
					.doc(contactId)
					.collection('binnacles')
					.doc(`eva_draft_${nowMs}`)
					.set({
						date: nowMs,
						createdAt: nowMs,
						action: 'eva_draft_reply',
						comment: `[Borrador Eva · ${autonomyMode}] ${reply}`,
						actorType: 'agent',
						actorId: 'eva_draft',
						auditStatus: handoff.triggered ? 'needs_review' : 'ok',
						evidence: JSON.stringify({
							autonomyMode,
							modelUsed,
							handoff,
							publicId: grounding.publicId ?? null
						})
					}),
				...(handoff.triggered
					? [
							admin.db
								.collection('contacts')
								.doc(contactId)
								.set({ evaPausedUntilMs: nowMs + EVA_HANDOFF_PAUSE_MS }, { merge: true })
						]
					: []),
				sendPushoverAlert(pushoverPayload)
			]);

			return json({
				ok: true,
				status: 'draft_saved',
				autonomyMode,
				modelUsed,
				reply,
				handoff,
				pushover: { shouldNotify: true, ...pushoverPayload }
			});
		}

		// 7. Pre-flight check justo antes de enviar por Zernio (por si contestó humano durante latencia LLM)
		const freshContactSnap = await admin.db.collection('contacts').doc(contactId).get();
		const freshContact = (freshContactSnap.data() || contact) as Partial<Contact>;
		const preFlight = evaluatePreFlightBeforeSend({
			contact: freshContact,
			nowMs: Date.now()
		});

		if (!preFlight.canSend) {
			return json({
				ok: true,
				status: preFlight.reason || 'aborted_preflight',
				autonomyMode
			});
		}

		// 8. Envío autónomo vía Zernio (pre-escribe evaSendingAtMs + guarda wa_outbound_ledger)
		const sendRes = await sendZernioMessage({
			to: contactPhone,
			type: 'text',
			text: reply,
			contactId,
			conversationId: lockResult.conversationId || (freshContact.waConversationId as string | undefined) || null,
			origin: 'eva',
			actorId: 'eva_autonomous'
		});

		const contactUpdates: Record<string, unknown> = {
			evaTurnCount: currentTurns + 1
		};
		if (handoff.triggered) {
			contactUpdates.evaPausedUntilMs = Date.now() + EVA_HANDOFF_PAUSE_MS;
		}

		await Promise.allSettled([
			admin.db.collection('contacts').doc(contactId).set(contactUpdates, { merge: true }),
			admin.db
				.collection('contacts')
				.doc(contactId)
				.collection('binnacles')
				.doc(`eva_sent_${sendRes.wamid || nowMs}`)
				.set({
					date: Date.now(),
					createdAt: Date.now(),
					action: handoff.triggered ? 'eva_handoff_sent' : 'eva_reply_sent',
					comment: reply,
					direction: 'outbound',
					channel: 'zernio_api',
					messageId: sendRes.wamid ?? null,
					actorType: 'agent',
					actorId: 'eva_autonomous',
					auditStatus: handoff.triggered ? 'needs_review' : 'ok',
					evidence: JSON.stringify({
						modelUsed,
						handoff,
						publicId: grounding.publicId ?? null,
						wamid: sendRes.wamid ?? null,
						paymentWarning: grounding.paymentWarning ?? null
					})
				}),
			sendPushoverAlert(pushoverPayload)
		]);

		return json({
			ok: true,
			status: handoff.triggered ? 'sent_with_handoff' : 'sent',
			autonomyMode,
			modelUsed,
			wamid: sendRes.wamid ?? null,
			reply,
			handoff,
			pushover: { shouldNotify: true, ...pushoverPayload }
		});
	} finally {
		await releaseDebounceBatch(admin.db, contactId, consumedIds, Date.now()).catch((err) =>
			console.warn('[Eva Respond] Error liberando lock de debounce:', err)
		);
	}
};
