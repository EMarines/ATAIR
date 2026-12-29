import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { Contact, Property, WaAttachment } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { normalizeProperty } from '$lib/functions/normalizeProperty';
import { getProposalUrl } from '$lib/functions/urlUtils';
import { sendZernioMessage } from '$lib/services/whatsapp';
import { sendPushoverAlert, type PushoverNotificationPayload } from '$lib/server/pushover';
import {
	buildPropertyGroundingContext,
	buildSearchFormUrl,
	buildStructuredHandoffSummary,
	EVA_HANDOFF_PAUSE_MS,
	EVA_LOCK_LEASE_MS,
	evaluateDebounceWindow,
	evaluateEvaContactEligibility,
	evaluatePreFlightBeforeSend,
	evaluateStopOrPauseIntent,
	extractPublicIdFromText,
	isLikelyAutomatedBotMessage,
	resolveAutonomyMode,
	verifyInternalSecret
} from '$lib/server/evaRespondCore';
import {
	buildEvaV2FallbackReply,
	buildEvaV2HandoffSummary,
	buildEvaV2ReplyPrompt,
	extractFallbackProfileFromText,
	formatConversationHistoryForPrompt,
	getIsoWeekKey,
	mergeExtractedProfileIntoContact,
	normalizeAudioMimeType,
	rankAndSelectEvaInventory,
	resolveHandoffFromAnalysis,
	type EvaHistoryMessage,
	type EvaInventorySearchResult
} from '$lib/server/evaV2Core';
import { loadEvaCatalogCached, verifyPropertiesStillAvailable } from '$lib/server/evaInventory';
import {
	analyzeLeadTurnWithGemini,
	composeEvaV2ReplyWithGemini,
	loadAudioClipsForGemini
} from '$lib/server/evaV2Brain';
import { evaluateMetaCapiTriggers } from '$lib/server/metaCapiCore';
import { sendZernioWhatsAppConversion } from '$lib/server/metaCapiClient';

async function resolveGroundedProperty(
	db: Firestore,
	candidatePublicId: string | undefined,
	combinedText: string,
	contact: Partial<Contact> & Record<string, unknown>
): Promise<Partial<Property> | null> {
	let targetPublicId =
		(candidatePublicId ? candidatePublicId.trim().toUpperCase() : undefined) ||
		extractPublicIdFromText(combinedText) ||
		(typeof contact.matchedPublicId === 'string'
			? contact.matchedPublicId.trim().toUpperCase()
			: undefined);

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

async function incrementEvaTelemetry(
	db: Firestore,
	nowMs: number,
	counters: Record<string, number>
): Promise<void> {
	const weekKey = getIsoWeekKey(nowMs);
	const payload: Record<string, unknown> = {
		weekKey,
		updatedAtMs: nowMs
	};
	for (const [k, v] of Object.entries(counters)) {
		if (v) {
			payload[k] = FieldValue.increment(v);
		}
	}
	await db
		.collection('system_config')
		.doc(`eva_telemetry_${weekKey}`)
		.set(payload, { merge: true })
		.catch((err) => console.warn('[Eva v2 Telemetry] Error actualizando contador semanal:', err));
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
	const consumedIdSet = new Set(consumedIds);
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

		// 2. Compuerta de elegibilidad Eva v2: SOLO E1–E4, A1, A2 activos
		const eligibility = evaluateEvaContactEligibility(contact);
		if (!eligibility.eligible) {
			await incrementEvaTelemetry(admin.db, nowMs, {
				turnsTotal: 1,
				skippedIneligible: 1
			});
			return json({
				ok: true,
				status: 'skipped_ineligible',
				autonomyMode,
				badge: eligibility.badge,
				reason: eligibility.reason
			});
		}

		// 3. Si un humano ya pausó a Eva, no intervenir
		if (Number(contact.evaPausedUntilMs || 0) > nowMs) {
			return json({ ok: true, status: 'skipped_human_paused', autonomyMode });
		}

		// 4. Filtro anti-bot (contestadoras automáticas)
		if (isLikelyAutomatedBotMessage(combinedText)) {
			return json({ ok: true, status: 'skipped_bot_detected', autonomyMode });
		}

		// 5. Leer historial reciente de `wa_events` + audios del turno actual
		const waEventsSnap = await admin.db
			.collection('contacts')
			.doc(contactId)
			.collection('wa_events')
			.orderBy('timestampMs', 'desc')
			.limit(14)
			.get();

		const historyMessages: EvaHistoryMessage[] = [];
		const currentAudioAttachments: WaAttachment[] = [];
		const currentAudioEventIds: string[] = [];

		for (const docSnap of waEventsSnap.docs) {
			const d = (docSnap.data() || {}) as Record<string, unknown>;
			const attachments = Array.isArray(d.attachments) ? (d.attachments as WaAttachment[]) : [];
			if (consumedIdSet.has(docSnap.id)) {
				const audioAtts = attachments.filter(
					(att) => att?.mediaType === 'audio' || normalizeAudioMimeType(att?.mimeType) !== null
				);
				if (audioAtts.length > 0) {
					currentAudioAttachments.push(...audioAtts);
					currentAudioEventIds.push(docSnap.id);
				}
				continue;
			}
			historyMessages.push({
				id: docSnap.id,
				direction: d.direction === 'outbound' ? 'outbound' : 'inbound',
				channel: typeof d.channel === 'string' ? d.channel : undefined,
				actorType:
					d.actorType === 'human' || d.actorType === 'agent' || d.actorType === 'system'
						? d.actorType
						: undefined,
				actorId: typeof d.actorId === 'string' ? d.actorId : undefined,
				text: typeof d.text === 'string' ? d.text : '',
				transcript: typeof d.transcript === 'string' ? d.transcript : undefined,
				timestampMs: Number(d.timestampMs || d.createdAt || 0),
				attachments
			});
		}

		const historyText = formatConversationHistoryForPrompt(historyMessages, 10);
		const audioClips = await loadAudioClipsForGemini(admin.bucket, currentAudioAttachments);

		// 6. Si no hay texto ni audio (ej. sticker o imagen sin pie), evitar alucinar
		if (!combinedText && audioClips.length === 0) {
			const mediaFallbackReply =
				'¡Recibido! ¿Me podrías escribir en breve o mandarme nota de voz con lo que buscas para ayudarte mejor?';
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
							timestamp: nowMs,
							to: contactId,
							action: 'eva_draft_reply',
							comment: `[Borrador Eva v2 · ${autonomyMode} · multimedia] ${mediaFallbackReply}`,
							actorType: 'agent',
							actorId: 'eva_v2_draft',
							auditStatus: 'ok',
							evidence: JSON.stringify({ autonomyMode, reason: 'non_text_non_audio_turn' })
						}),
					incrementEvaTelemetry(admin.db, nowMs, { turnsTotal: 1, draftsSaved: 1 })
				]);
				return json({
					ok: true,
					status: 'draft_saved',
					autonomyMode,
					reply: mediaFallbackReply,
					reason: 'non_text_non_audio_turn'
				});
			}

			const freshSnap = await admin.db.collection('contacts').doc(contactId).get();
			const preFlight = evaluatePreFlightBeforeSend({
				contact: (freshSnap.data() || contact) as Partial<Contact>,
				nowMs: Date.now()
			});
			if (!preFlight.canSend) {
				return json({ ok: true, status: preFlight.reason || 'aborted_preflight', autonomyMode });
			}

			const sendRes = await sendZernioMessage({
				to: contactPhone,
				type: 'text',
				text: mediaFallbackReply,
				contactId,
				conversationId:
					lockResult.conversationId || (contact.waConversationId as string | undefined) || null,
				origin: 'eva',
				actorId: 'eva_v2_autonomous'
			});

			const sentAtMs = Date.now();
			await Promise.allSettled([
				admin.db
					.collection('contacts')
					.doc(contactId)
					.collection('wa_events')
					.doc(`outbound_eva_${sendRes.wamid || sentAtMs}`)
					.set({
						contactId,
						direction: 'outbound',
						channel: 'eva_v2',
						messageType: 'text',
						messageId: sendRes.wamid ?? null,
						text: mediaFallbackReply,
						timestampMs: sentAtMs,
						createdAt: sentAtMs,
						hasAttachments: false,
						actorType: 'agent',
						actorId: 'eva_v2_autonomous',
						auditStatus: 'ok'
					}),
				incrementEvaTelemetry(admin.db, sentAtMs, { turnsTotal: 1, sentAutonomous: 1 })
			]);

			return json({
				ok: true,
				status: 'sent',
				autonomyMode,
				wamid: sendRes.wamid ?? null,
				reply: mediaFallbackReply,
				reason: 'non_text_non_audio_turn'
			});
		}

		// 7. Resolver propiedad de contexto inicial (por texto / contacto / anuncio Meta)
		const initialGroundedProperty = await resolveGroundedProperty(
			admin.db,
			undefined,
			combinedText,
			contact
		);

		// 8. Paso A (Gemini Multimodal JSON): intención, audioTranscript, criterios México
		const { analysis, modelUsed: analyzerModel } = await analyzeLeadTurnWithGemini({
			historyText,
			currentText: combinedText,
			audioClips,
			existingContact: contact,
			groundedPublicId: initialGroundedProperty?.public_id
				? String(initialGroundedProperty.public_id)
				: undefined
		});

		const audioTranscript = analysis?.audioTranscript || null;
		const effectiveText = [combinedText, audioTranscript].filter(Boolean).join('\n').trim();

		// Persistir transcripción auditable en `wa_events` si vino nota de voz
		if (audioTranscript && currentAudioEventIds.length > 0) {
			await Promise.allSettled(
				currentAudioEventIds.map((evId) =>
					admin.db
						.collection('contacts')
						.doc(contactId)
						.collection('wa_events')
						.doc(evId)
						.set(
							{
								transcript: audioTranscript,
								transcribedBy: analyzerModel,
								updatedAt: Date.now()
							},
							{ merge: true }
						)
				)
			);
		}

		// 9. Guardia Stop / Pause (determinística + semántica) -> silencio total + Pushover P0
		const deterministicStop = evaluateStopOrPauseIntent(effectiveText);
		const stopIntent: 'none' | 'pause' | 'stop' =
			deterministicStop.intent === 'stop' || analysis?.intent === 'stop'
				? 'stop'
				: deterministicStop.intent === 'pause' || analysis?.intent === 'pause'
					? 'pause'
					: 'none';

		if (stopIntent === 'stop' || stopIntent === 'pause') {
			const stopReason =
				deterministicStop.intent !== 'none'
					? deterministicStop.reason
					: `Intención detectada por Eva v2: ${stopIntent}`;
			const pushoverPayload: PushoverNotificationPayload = {
				title: `ATAIR · Lead pidió ${stopIntent === 'stop' ? 'baja (IN)' : 'pausa (PAU)'}`,
				message: buildStructuredHandoffSummary({
					contactName,
					phone: contactPhone,
					reason: stopReason,
					combinedText: effectiveText,
					contactId
				}),
				priority: 0,
				url: contactUrl,
				urlTitle: 'Ver ficha en ATAIR'
			};

			await Promise.allSettled([
				admin.db.collection('contacts').doc(contactId).set(
					{ evaPausedUntilMs: nowMs + EVA_HANDOFF_PAUSE_MS },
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
						timestamp: nowMs,
						to: contactId,
						action: 'eva_stop_silence',
						comment: `Eva v2 guardó silencio automático (${stopIntent}): ${stopReason}`,
						actorType: 'agent',
						actorId: 'eva_v2_stop_guard',
						auditStatus: 'ok',
						evidence: JSON.stringify({
							intent: stopIntent,
							combinedText,
							audioTranscript,
							analyzerModel
						})
					}),
				incrementEvaTelemetry(admin.db, nowMs, {
					turnsTotal: 1,
					stopOrPause: 1,
					audioProcessed: audioClips.length > 0 ? 1 : 0
				}),
				sendPushoverAlert(pushoverPayload)
			]);

			return json({
				ok: true,
				status: 'stopped_by_lead',
				autonomyMode,
				stopIntent,
				audioTranscript,
				pushover: { shouldNotify: true, ...pushoverPayload }
			});
		}

		// 10. Fusión de perfil México y promoción monotónica de etapa (sin tocar `notes`/`comContact`)
		const effectiveExtractedProfile = analysis?.extractedProfile
			? analysis.extractedProfile
			: extractFallbackProfileFromText(effectiveText);
		const profileMerge = mergeExtractedProfileIntoContact(
			contact,
			effectiveExtractedProfile,
			analysis?.intent,
			nowMs
		);

		// Re-resolver propiedad si el extractor detectó una clave MH-/EB- (ej. dentro de nota de voz)
		const groundedProperty =
			analysis?.mentionedPublicId &&
			analysis.mentionedPublicId !== String(initialGroundedProperty?.public_id || '').toUpperCase()
				? await resolveGroundedProperty(admin.db, analysis.mentionedPublicId, effectiveText, contact)
				: initialGroundedProperty ||
					(audioTranscript
						? await resolveGroundedProperty(admin.db, undefined, effectiveText, contact)
						: null);

		const grounding = buildPropertyGroundingContext({
			property: groundedProperty,
			contact: profileMerge.mergedContact,
			contactId
		});

		// 11. Paso B: Búsqueda viva determinista en inventario Firestore (SOLO MH → EB → S1)
		const hasSearchCriteria = Boolean(
			profileMerge.mergedContact.budget ||
				(Array.isArray(profileMerge.mergedContact.locaProperty) &&
					profileMerge.mergedContact.locaProperty.length > 0) ||
				profileMerge.mergedContact.evaProfile?.coloniaQuery ||
				profileMerge.mergedContact.selecTP
		);
		const shouldSearchInventory = Boolean(
			analysis?.needsInventorySearch ||
				(groundedProperty && !grounding.available) ||
				Boolean(grounding.paymentIncompatibleReason) ||
				(!groundedProperty && hasSearchCriteria)
		);

		let searchResult: EvaInventorySearchResult = {
			recommended: [],
			recommendedPublicIds: [],
			hiddenSynergyIds: [],
			strategy: 'none'
		};

		if (shouldSearchInventory) {
			const catalog = await loadEvaCatalogCached(admin.db, nowMs);
			const excludePublicIds = grounding.publicId ? [grounding.publicId] : [];
			const candidateResult = rankAndSelectEvaInventory({
				contact: profileMerge.mergedContact,
				catalog,
				excludePublicIds,
				preferredZones: effectiveExtractedProfile.zones,
				coloniaQuery:
					effectiveExtractedProfile.coloniaQuery ||
					profileMerge.mergedContact.evaProfile?.coloniaQuery ||
					null,
				maxResults: 2
			});

			// Revalidar en vivo en Firestore que las elegidas sigan disponibles antes de ofrecerlas
			const verified = await verifyPropertiesStillAvailable(admin.db, candidateResult.recommended);
			searchResult = {
				...candidateResult,
				recommended: verified,
				recommendedPublicIds: verified
					.map((p) => String(p.public_id || p.id || '').trim().toUpperCase())
					.filter(Boolean)
			};
		}

		// 12. Handoff + horario de silencio Pushover Priority 2 (`America/Chihuahua`)
		const currentTurns = Number(contact.evaTurnCount || 0);
		const handoff = resolveHandoffFromAnalysis({
			analysis,
			combinedText: effectiveText,
			currentTurnCount: currentTurns,
			nowMs
		});

		// 13. Paso C: Redacción corta con neuroventas + guardia anti-alucinación de URLs
		const searchUrl = buildSearchFormUrl(contactId);
		const allowedUrls = Array.from(
			new Set(
				[
					grounding.ctaUrl,
					searchUrl,
					...searchResult.recommended
						.map((p) =>
							p.public_id ? getProposalUrl(String(p.public_id), { id: contactId }) : ''
						)
						.filter(Boolean)
				].filter(Boolean)
			)
		);

		const systemPrompt = buildEvaV2ReplyPrompt({
			contactName,
			contactId,
			historyText,
			currentText: effectiveText,
			grounding,
			recommendedProperties: searchResult.recommended,
			hiddenSynergyCount: searchResult.hiddenSynergyIds.length,
			handoff,
			missingNextQuestionKey: profileMerge.missingNextQuestionKey,
			mergedContact: profileMerge.mergedContact
		});

		const fallbackReply = buildEvaV2FallbackReply({
			contactName,
			contactId,
			grounding,
			recommendedProperties: searchResult.recommended,
			handoff
		});

		const {
			reply,
			modelUsed: replyModel,
			safetyReason
		} = await composeEvaV2ReplyWithGemini({
			systemPrompt,
			userMessage: effectiveText || 'Hola, quiero información.',
			allowedUrls,
			fallbackReply
		});

		const summaryText = buildEvaV2HandoffSummary({
			contactName,
			phone: contactPhone,
			contactId,
			reason: handoff.triggered
				? handoff.label || handoff.reason || 'Handoff'
				: autonomyMode === 'autonomous'
					? 'Eva v2 respondió automáticamente'
					: 'Borrador de Eva v2 listo',
			combinedText: effectiveText,
			audioTranscript,
			previousBadge: profileMerge.previousBadge,
			promotedToBadge: profileMerge.promotedToBadge,
			mergedContact: profileMerge.mergedContact,
			publicId: grounding.publicId,
			recommendedPublicIds: searchResult.recommendedPublicIds,
			hiddenSynergyIds: searchResult.hiddenSynergyIds,
			quietHoursDowngraded: handoff.quietHoursDowngraded
		});

		const pushoverPayload: PushoverNotificationPayload = handoff.triggered
			? {
					title:
						handoff.reason === 'cita'
							? `${handoff.isQuietHours ? '🌙' : '🚨'} CITA SOLICITADA · ${contactName}`
							: `ATAIR · Atención requerida (${handoff.reason})`,
					message: summaryText,
					priority: handoff.pushoverPriority,
					url: contactUrl,
					urlTitle: 'Abrir contacto en ATAIR'
				}
			: {
					title: `ATAIR · Lead activo (${autonomyMode}): ${contactName}`,
					message: `${summaryText}\nEva: ${reply.slice(0, 180)}`,
					priority: 0,
					url: contactUrl,
					urlTitle: 'Abrir contacto en ATAIR'
				};

		// 12b. Evaluar eventos Meta CAPI (`ctwa_clid`: LeadSubmitted / QualifiedLead, nunca Schedule)
		const capiEval = evaluateMetaCapiTriggers({
			contactId,
			contact: profileMerge.mergedContact,
			promotedToBadge: profileMerge.promotedToBadge,
			handoffReason: handoff.triggered ? handoff.reason : undefined,
			changedFields: profileMerge.changedFields,
			nowMs
		});
		const capiCandidateEvents = capiEval.eventsToSend.map((e) => e.eventName);

		const telemetryCounters: Record<string, number> = {
			turnsTotal: 1,
			...(audioClips.length > 0 ? { audioProcessed: 1 } : {}),
			...(shouldSearchInventory ? { inventorySearches: 1 } : {}),
			...(searchResult.recommendedPublicIds.length > 0 ? { propertiesRecommended: searchResult.recommendedPublicIds.length } : {}),
			...(searchResult.hiddenSynergyIds.length > 0 ? { hiddenSynergyHits: 1 } : {}),
			...(profileMerge.promotedToBadge ? { stagePromotions: 1 } : {}),
			...(handoff.triggered ? { handoffsTotal: 1 } : {}),
			...(handoff.reason === 'cita' ? { appointmentsRequested: 1 } : {}),
			...(handoff.quietHoursDowngraded ? { quietHoursDowngraded: 1 } : {}),
			...(safetyReason ? { safetyFallbacks: 1 } : {})
		};

		// 14. Modo manual / assisted -> NO envía WhatsApp ni muta perfil/etapa; guarda borrador auditable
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
						timestamp: nowMs,
						to: contactId,
						action: 'eva_draft_reply',
						comment: `[Borrador Eva v2 · ${autonomyMode}] ${reply}`,
						actorType: 'agent',
						actorId: 'eva_v2_draft',
						auditStatus: handoff.triggered ? 'needs_review' : 'ok',
						evidence: JSON.stringify({
							autonomyMode,
							analyzerModel,
							replyModel,
							safetyReason: safetyReason ?? null,
							intent: analysis?.intent ?? null,
							audioTranscript,
							handoff,
							publicId: grounding.publicId ?? null,
							recommendedPublicIds: searchResult.recommendedPublicIds,
							hiddenSynergyIds: searchResult.hiddenSynergyIds,
							inventoryStrategy: searchResult.strategy,
							proposedContactPatch: profileMerge.contactPatch,
							changedFields: profileMerge.changedFields,
							promotedToStage: profileMerge.promotedToStage ?? null,
							capiCandidateEvents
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
				incrementEvaTelemetry(admin.db, nowMs, { ...telemetryCounters, draftsSaved: 1 }),
				sendPushoverAlert(pushoverPayload)
			]);

			return json({
				ok: true,
				status: 'draft_saved',
				autonomyMode,
				analyzerModel,
				replyModel,
				reply,
				audioTranscript,
				recommendedPublicIds: searchResult.recommendedPublicIds,
				hiddenSynergyIds: searchResult.hiddenSynergyIds,
				proposedContactPatch: profileMerge.contactPatch,
				promotedToStage: profileMerge.promotedToStage ?? null,
				capiCandidateEvents,
				handoff,
				pushover: { shouldNotify: true, ...pushoverPayload }
			});
		}

		// 15. Pre-flight check justo antes de enviar por Zernio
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

		// 16. Envío autónomo vía Zernio (pre-escribe evaSendingAtMs + wa_outbound_ledger)
		const sendRes = await sendZernioMessage({
			to: contactPhone,
			type: 'text',
			text: reply,
			contactId,
			conversationId:
				lockResult.conversationId || (freshContact.waConversationId as string | undefined) || null,
			origin: 'eva',
			actorId: 'eva_v2_autonomous'
		});

		const sentAtMs = Date.now();
		const contactUpdates: Record<string, unknown> = {
			...profileMerge.contactPatch,
			evaTurnCount: currentTurns + 1,
			plazaId: contact.plazaId || 'chihuahua',
			associatedId: contact.associatedId ?? null
		};
		if (handoff.triggered) {
			contactUpdates.evaPausedUntilMs = sentAtMs + EVA_HANDOFF_PAUSE_MS;
		}
		if (searchResult.recommendedPublicIds.length > 0) {
			contactUpdates.sendedProperties = FieldValue.arrayUnion(...searchResult.recommendedPublicIds);
		}

		const capiDispatchPromise =
			capiEval.eligible && capiEval.eventsToSend.length > 0
				? Promise.allSettled(
						capiEval.eventsToSend.map(async (ev) => {
							const convRes = await sendZernioWhatsAppConversion({
								eventName: ev.eventName,
								eventId: ev.eventId,
								conversationId:
									sendRes.conversationId ||
									lockResult.conversationId ||
									(freshContact.waConversationId as string | undefined) ||
									null,
								phone: contactPhone
							});
							const evNowMs = Date.now();
							const metaCapiPatch: Record<string, unknown> = {
								lastAdEntryMs: capiEval.adEntryMs,
								lastEventId: ev.eventId,
								lastEventName: ev.eventName,
								lastDispatchedAtMs: evNowMs,
								lastError: convRes.ok ? null : convRes.error || 'unknown_error'
							};
							if (convRes.ok && ev.eventName === 'LeadSubmitted') {
								metaCapiPatch.leadSubmittedAtMs = evNowMs;
							}
							if (convRes.ok && ev.eventName === 'QualifiedLead') {
								metaCapiPatch.qualifiedLeadAtMs = evNowMs;
							}
							await Promise.allSettled([
								admin.db
									.collection('contacts')
									.doc(contactId)
									.set({ metaCapi: metaCapiPatch }, { merge: true }),
								admin.db
									.collection('contacts')
									.doc(contactId)
									.collection('binnacles')
									.doc(`meta_capi_${ev.eventName}_${evNowMs}`)
									.set({
										date: evNowMs,
										createdAt: evNowMs,
										timestamp: evNowMs,
										to: contactId,
										action: `meta_capi_${ev.eventName}`,
										comment: convRes.ok
											? `Evento Meta CAPI enviado (${ev.eventName}) — ${ev.triggerReason}`
											: `Error enviando Meta CAPI (${ev.eventName}): ${convRes.error}`,
										actorType: 'system',
										actorId: 'meta_capi_zernio',
										auditStatus: convRes.ok ? 'ok' : 'needs_review',
										evidence: JSON.stringify({
											eventName: ev.eventName,
											eventId: ev.eventId,
											triggerReason: ev.triggerReason,
											adEntryMs: capiEval.adEntryMs,
											status: convRes.status,
											eventsReceived: convRes.eventsReceived,
											eventsFailed: convRes.eventsFailed,
											error: convRes.error ?? null
										})
									}),
								incrementEvaTelemetry(
									admin.db,
									evNowMs,
									convRes.ok
										? ev.eventName === 'LeadSubmitted'
											? { capiLeadSubmitted: 1 }
											: { capiQualifiedLead: 1 }
										: { capiErrors: 1 }
								)
							]);
						})
					)
				: Promise.resolve();

		await Promise.allSettled([
			admin.db.collection('contacts').doc(contactId).set(contactUpdates, { merge: true }),
			admin.db
				.collection('contacts')
				.doc(contactId)
				.collection('wa_events')
				.doc(`outbound_eva_${sendRes.wamid || sentAtMs}`)
				.set({
					contactId,
					direction: 'outbound',
					channel: 'eva_v2',
					messageType: 'text',
					messageId: sendRes.wamid ?? null,
					text: reply,
					timestampMs: sentAtMs,
					createdAt: sentAtMs,
					hasAttachments: false,
					actorType: 'agent',
					actorId: 'eva_v2_autonomous',
					auditStatus: handoff.triggered ? 'needs_review' : 'ok'
				}),
			admin.db
				.collection('contacts')
				.doc(contactId)
				.collection('binnacles')
				.doc(`eva_sent_${sendRes.wamid || sentAtMs}`)
				.set({
					date: sentAtMs,
					createdAt: sentAtMs,
					timestamp: sentAtMs,
					to: contactId,
					action: handoff.triggered ? 'eva_handoff_sent' : 'eva_reply_sent',
					comment: reply,
					direction: 'outbound',
					channel: 'zernio_api',
					messageId: sendRes.wamid ?? null,
					actorType: 'agent',
					actorId: 'eva_v2_autonomous',
					auditStatus: handoff.triggered ? 'needs_review' : 'ok',
					evidence: JSON.stringify({
						analyzerModel,
						replyModel,
						safetyReason: safetyReason ?? null,
						intent: analysis?.intent ?? null,
						audioTranscript,
						handoff,
						publicId: grounding.publicId ?? null,
						recommendedPublicIds: searchResult.recommendedPublicIds,
						hiddenSynergyIds: searchResult.hiddenSynergyIds,
						inventoryStrategy: searchResult.strategy,
						updatedFields: profileMerge.changedFields,
						promotedToStage: profileMerge.promotedToStage ?? null,
						capiCandidateEvents,
						wamid: sendRes.wamid ?? null,
						paymentWarning: grounding.paymentWarning ?? null
					})
				}),
			incrementEvaTelemetry(admin.db, sentAtMs, {
				...telemetryCounters,
				sentAutonomous: 1,
				...(profileMerge.changedFields.length > 0 ? { profileUpdates: 1 } : {})
			}),
			capiDispatchPromise,
			sendPushoverAlert(pushoverPayload)
		]);

		return json({
			ok: true,
			status: handoff.triggered ? 'sent_with_handoff' : 'sent',
			autonomyMode,
			analyzerModel,
			replyModel,
			wamid: sendRes.wamid ?? null,
			reply,
			audioTranscript,
			recommendedPublicIds: searchResult.recommendedPublicIds,
			hiddenSynergyIds: searchResult.hiddenSynergyIds,
			updatedFields: profileMerge.changedFields,
			promotedToStage: profileMerge.promotedToStage ?? null,
			capiEvents: capiCandidateEvents,
			handoff,
			pushover: { shouldNotify: true, ...pushoverPayload }
		});
	} finally {
		await releaseDebounceBatch(admin.db, contactId, consumedIds, Date.now()).catch((err) =>
			console.warn('[Eva Respond] Error liberando lock de debounce:', err)
		);
	}
};
