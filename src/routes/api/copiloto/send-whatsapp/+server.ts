import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { FieldValue } from 'firebase-admin/firestore';
import type { Contact, CopilotoTodoMeta, Property } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { sendZernioMessage } from '$lib/services/whatsapp';
import {
	authorizeWhatsAppSendRequest,
	evaluatePropertySendGuards,
	formatPhoneForZernio
} from '$lib/server/waSendCore';
import { getIsoWeekKey } from '$lib/server/evaV2Core';
import {
	CIA_DEFAULT_DAILY_LIMIT,
	evaluateCiaDailyCap,
	formatZernioCiaError,
	getChihuahuaDateKey,
	isWhatsAppWindowOpen,
	resolveCiaWhatsAppDispatch
} from '$lib/server/ciaWhatsAppCore';

export const GET: RequestHandler = async ({ request, url }) => {
	const admin = getFirebaseAdmin();
	if (!admin) {
		return json({ ok: false, error: 'Firebase Admin not configured' }, { status: 503 });
	}

	const authCheck = await authorizeWhatsAppSendRequest({
		internalSecretHeader: request.headers.get('x-internal-secret'),
		authorizationHeader: request.headers.get('authorization'),
		expectedInternalSecret: env.ATAIR_INTERNAL_API_SECRET,
		adminEmailsEnv: env.ATAIR_ADMIN_EMAILS,
		verifyIdToken: (token) => admin.auth.verifyIdToken(token)
	});

	if ('status' in authCheck) {
		return json({ ok: false, error: authCheck.error }, { status: authCheck.status });
	}

	const nowMs = Date.now();
	const dateKey = getChihuahuaDateKey(nowMs);
	const [runtimeSnap, dailySnap] = await Promise.all([
		admin.db.collection('system_config').doc('eva_runtime').get(),
		admin.db.collection('system_config').doc(`cia_daily_${dateKey}`).get()
	]);

	const runtime = runtimeSnap.exists ? runtimeSnap.data() || {} : {};
	const daily = dailySnap.exists ? dailySnap.data() || {} : {};
	const dailyLimit =
		Number.isFinite(Number(runtime.ciaDailyLimit)) && Number(runtime.ciaDailyLimit) > 0
			? Math.floor(Number(runtime.ciaDailyLimit))
			: CIA_DEFAULT_DAILY_LIMIT;
	const sentCount = Number(daily.sentCount || 0);
	const freeTextCount = Number(daily.freeTextCount || 0);
	const templateCount = Number(daily.templateCount || 0);
	const ciaAutonomyMode = String(runtime.ciaAutonomyMode || 'assisted');

	let contactWindow: { open: boolean; expiresAtMs: number | null } | null = null;
	const contactId = url.searchParams.get('contactId')?.trim() || '';
	if (contactId) {
		const contactSnap = await admin.db.collection('contacts').doc(contactId).get();
		if (contactSnap.exists) {
			const c = contactSnap.data() || {};
			contactWindow = isWhatsAppWindowOpen(
				{
					waWindowExpiresAtMs: Number(c.waWindowExpiresAtMs || 0) || null,
					waLastInboundMs: Number(c.waLastInboundMs || 0) || null,
					lastInboundMs: Number(c.lastInboundMs || 0) || null
				},
				nowMs
			);
		}
	}

	return json({
		ok: true,
		dateKey,
		sentCount,
		freeTextCount,
		templateCount,
		dailyLimit,
		remaining: Math.max(0, dailyLimit - sentCount),
		ciaAutonomyMode,
		...(contactWindow ? { contactWindow } : {})
	});
};

export const POST: RequestHandler = async ({ request }) => {
	const admin = getFirebaseAdmin();
	if (!admin) {
		return json({ success: false, error: 'Firebase Admin no configurado en el servidor.' }, { status: 503 });
	}

	const authCheck = await authorizeWhatsAppSendRequest({
		internalSecretHeader: request.headers.get('x-internal-secret'),
		authorizationHeader: request.headers.get('authorization'),
		expectedInternalSecret: env.ATAIR_INTERNAL_API_SECRET,
		adminEmailsEnv: env.ATAIR_ADMIN_EMAILS,
		verifyIdToken: (token) => admin.auth.verifyIdToken(token)
	});

	if ('status' in authCheck) {
		return json({ success: false, error: authCheck.error }, { status: authCheck.status });
	}

	let body: {
		contactId?: string;
		todoId?: string;
		draftText?: string;
		meta?: Partial<CopilotoTodoMeta>;
		afterMissedCall?: boolean;
	};
	try {
		body = await request.json();
	} catch {
		return json({ success: false, error: 'JSON inválido.' }, { status: 400 });
	}

	const contactId = String(body?.contactId || body?.meta?.contactId || '').trim();
	const todoId = String(body?.todoId || '').trim();
	const meta = (body?.meta || {}) as Partial<CopilotoTodoMeta>;
	const afterMissedCall = body?.afterMissedCall === true;

	if (!contactId) {
		return json({ success: false, error: 'Falta contactId.' }, { status: 400 });
	}

	const isPausedCard = meta.stage === 'PAU' || Boolean(meta.isPausedCheckIn);

	// Candado global anti-envío ante pausa o rechazo
	if (meta.inboundStopIntent === 'stop' || (meta.inboundStopIntent === 'pause' && !isPausedCard)) {
		return json(
			{
				success: false,
				error:
					'Envío bloqueado por regla global: este lead pidió pausa o indicó que ya no busca inmueble.'
			},
			{ status: 403 }
		);
	}

	const nowMs = Date.now();
	const dateKey = getChihuahuaDateKey(nowMs);
	const weekKey = getIsoWeekKey(nowMs);
	const telemetryRef = admin.db.collection('system_config').doc(`eva_telemetry_${weekKey}`);
	const dailyRef = admin.db.collection('system_config').doc(`cia_daily_${dateKey}`);

	const [contactSnap, runtimeSnap, dailySnap] = await Promise.all([
		admin.db.collection('contacts').doc(contactId).get(),
		admin.db.collection('system_config').doc('eva_runtime').get(),
		dailyRef.get()
	]);

	if (!contactSnap.exists) {
		return json({ success: false, error: 'Contacto no encontrado en Firestore.' }, { status: 404 });
	}

	const contact = { id: contactSnap.id, ...(contactSnap.data() || {}) } as Contact & {
		id: string;
		waWindowExpiresAtMs?: number | null;
		waLastInboundMs?: number | null;
		lastInboundMs?: number | null;
		waConversationId?: string | null;
		plazaId?: string;
		associatedId?: string;
	};

	const rawPhone = String(contact.telephon || (contact as any).phone || meta.telephon || '').trim();
	const to = formatPhoneForZernio(rawPhone);
	if (to.length < 10) {
		return json(
			{ success: false, error: `Número telefónico inválido (${rawPhone || 'vacío'}).` },
			{ status: 400 }
		);
	}

	const runtime = runtimeSnap.exists ? runtimeSnap.data() || {} : {};
	const daily = dailySnap.exists ? dailySnap.data() || {} : {};
	const dailyLimit =
		Number.isFinite(Number(runtime.ciaDailyLimit)) && Number(runtime.ciaDailyLimit) > 0
			? Math.floor(Number(runtime.ciaDailyLimit))
			: CIA_DEFAULT_DAILY_LIMIT;
	const sentToday = Number(daily.sentCount || 0);

	// Candado diario anti-ban
	const capCheck = evaluateCiaDailyCap(sentToday, dailyLimit);
	if (!capCheck.allowed) {
		await telemetryRef
			.set(
				{
					weekKey,
					updatedAtMs: nowMs,
					ciaWaBlockedByCap: FieldValue.increment(1)
				},
				{ merge: true }
			)
			.catch(() => {});
		return json(
			{
				success: false,
				error: capCheck.error,
				dailyCap: capCheck
			},
			{ status: 429 }
		);
	}

	// Validar propiedad si la tarjeta envía propiedad
	const isPropertySendCard =
		!afterMissedCall &&
		!meta.isE4SaturationCheckIn &&
		!isPausedCard &&
		meta.stage !== 'E3' &&
		Array.isArray(meta.propertyIds) &&
		meta.propertyIds.length > 0 &&
		(meta.stage === 'E4' ||
			meta.stage === 'E1' ||
			(meta.stage === 'E2' && meta.e2Step === 'send_options'));

	let property: (Property & { id?: string }) | null = null;
	const warnings: string[] = [];

	if (isPropertySendCard && meta.propertyIds?.[0]) {
		const propId = String(meta.propertyIds[0]).trim();
		const propSnap = await admin.db.collection('properties').doc(propId).get();
		if (propSnap.exists) {
			property = { id: propSnap.id, ...(propSnap.data() || {}) } as Property & { id: string };
			const guard = evaluatePropertySendGuards(property, contact);
			if (!guard.allowed) {
				return json({ success: false, error: guard.error }, { status: 403 });
			}
			if (guard.warning) {
				warnings.push(guard.warning);
			}
		}
	}

	const dispatch = resolveCiaWhatsAppDispatch({
		contact,
		meta,
		draftText: body?.draftText ?? meta.whatsappDraft ?? '',
		property,
		nowMs,
		afterMissedCall
	});

	const origin = authCheck.isInternal ? 'cia_autonomous' : 'cia_assisted';
	let sendRes;
	try {
		if (dispatch.deliveryType === 'free_text') {
			sendRes = await sendZernioMessage({
				to,
				type: 'text',
				text: dispatch.text,
				contactId,
				conversationId: contact.waConversationId || null,
				origin,
				actorId: authCheck.actorId
			});
		} else {
			sendRes = await sendZernioMessage({
				to,
				type: 'template',
				templateName: dispatch.templateName,
				languageCode: dispatch.languageCode,
				components: dispatch.components,
				contactId,
				conversationId: contact.waConversationId || null,
				origin,
				actorId: authCheck.actorId
			});
		}
	} catch (err: any) {
		const rawError = err?.message || String(err);
		await telemetryRef
			.set(
				{
					weekKey,
					updatedAtMs: nowMs,
					ciaWaErrors: FieldValue.increment(1)
				},
				{ merge: true }
			)
			.catch(() => {});
		return json(
			{
				success: false,
				error: formatZernioCiaError(rawError),
				rawError
			},
			{ status: 502 }
		);
	}

	const sentAtMs = Date.now();
	const wamid = sendRes.wamid || null;
	const newSentCount = sentToday + 1;

	const actionLabel = afterMissedCall
		? 'WhatsApp tras llamada sin respuesta (Copiloto): '
		: isPausedCard
			? 'Chequeo trimestral Pausado (Copiloto): '
			: meta.isE4SaturationCheckIn
				? 'Chequeo anti-saturación E4 (Copiloto): '
				: meta.coldStep === 'step1_check'
					? 'Reactivación E3 Paso 1 (Copiloto): '
					: meta.coldStep === 'step2_send_link'
						? 'Reactivación E3 Paso 2 - Link /buscar (Copiloto): '
						: meta.stage === 'E3'
							? 'Formulario E3 enviado por WhatsApp: '
							: 'WhatsApp Copiloto enviado: ';

	const writes: Promise<unknown>[] = [
		dailyRef.set(
			{
				dateKey,
				dailyLimit,
				lastSentAtMs: sentAtMs,
				sentCount: FieldValue.increment(1),
				...(dispatch.deliveryType === 'free_text'
					? { freeTextCount: FieldValue.increment(1) }
					: { templateCount: FieldValue.increment(1) })
			},
			{ merge: true }
		),
		telemetryRef.set(
			{
				weekKey,
				updatedAtMs: sentAtMs,
				ciaWaSentTotal: FieldValue.increment(1),
				...(dispatch.deliveryType === 'free_text'
					? { ciaWaFreeText: FieldValue.increment(1) }
					: { ciaWaTemplate: FieldValue.increment(1) })
			},
			{ merge: true }
		),
		admin.db
			.collection('contacts')
			.doc(contactId)
			.collection('binnacles')
			.doc(`cia_wa_${(wamid || String(sentAtMs)).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)}`)
			.set(
				{
					date: sentAtMs,
					createdAt: sentAtMs,
					timestamp: sentAtMs,
					to: contactId,
					action: `cia_whatsapp_${dispatch.deliveryType}`,
					comment: dispatch.previewText.slice(0, 300),
					direction: 'outbound',
					channel: 'zernio_api',
					deliveryType: dispatch.deliveryType,
					templateName: dispatch.templateName,
					messageId: wamid,
					plazaId: contact.plazaId || 'chihuahua',
					associatedId: contact.associatedId || authCheck.actorId,
					actorType: authCheck.actorType,
					actorId: authCheck.actorId,
					auditStatus: warnings.length > 0 ? 'needs_review' : 'ok',
					evidence: JSON.stringify({
						origin,
						todoId: todoId || null,
						stage: meta.stage || null,
						afterMissedCall,
						deliveryType: dispatch.deliveryType,
						templateName: dispatch.templateName,
						wamid,
						warnings
					})
				},
				{ merge: true }
			)
	];

	// Bitácora raíz compatible con copilotoPlanner.ts
	if (isPropertySendCard && Array.isArray(meta.propertyIds) && meta.propertyIds.length > 0) {
		for (const propId of meta.propertyIds) {
			writes.push(
				admin.db.collection('binnacles').add({
					date: sentAtMs,
					to: contactId,
					comment: String(propId),
					action: 'Propiedad enviada: ',
					channel: 'zernio_api',
					wamid
				})
			);
		}
	} else {
		writes.push(
			admin.db.collection('binnacles').add({
				date: sentAtMs,
				to: contactId,
				comment: dispatch.previewText.slice(0, 220),
				action: actionLabel,
				channel: 'zernio_api',
				wamid
			})
		);
	}

	// Actualizar contacto
	const contactPatch: Record<string, any> = {
		lastContact: sentAtMs
	};
	if (isPausedCard) {
		contactPatch.isActive = false;
		contactPatch.inactiveReason = 'pausado';
		contactPatch.reactivateAt = sentAtMs + 90 * 86_400_000;
	}
	if (isPropertySendCard && Array.isArray(meta.propertyIds) && meta.propertyIds.length > 0) {
		contactPatch.sendedProperties = FieldValue.arrayUnion(
			...meta.propertyIds.map((id) => String(id).trim()).filter(Boolean)
		);
	}
	writes.push(admin.db.collection('contacts').doc(contactId).set(contactPatch, { merge: true }));

	// Trazabilidad en tarjeta Todo
	if (todoId) {
		writes.push(
			admin.db
				.collection('todos')
				.doc(todoId)
				.update({
					'copilotoMeta.executedAt': sentAtMs,
					'copilotoMeta.lastZernioWamid': wamid,
					'copilotoMeta.lastZernioDeliveryType': dispatch.deliveryType,
					'copilotoMeta.lastZernioTemplateName': dispatch.templateName
				})
				.catch(() => {})
		);
	}

	await Promise.allSettled(writes);

	return json({
		success: true,
		deliveryType: dispatch.deliveryType,
		templateName: dispatch.templateName,
		previewText: dispatch.previewText,
		wamid,
		warnings,
		dailyCap: {
			sentCount: newSentCount,
			dailyLimit,
			remaining: Math.max(0, dailyLimit - newSentCount)
		}
	});
};
