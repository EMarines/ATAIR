import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { sendZernioMessage } from '$lib/services/whatsapp';
import { authorizeTramiteAdmin } from '$lib/server/tramitesIngestCore';
import { formatPhoneForZernio } from '$lib/server/waSendCore';
import {
	buildWaMeUrl,
	computeUnifiedWaWindow
} from '$lib/tramites/tramitesAlertsAndWaUtils';
import type {
	IntervinienteTramite,
	TramiteBitacoraEntry,
	TramiteExpediente
} from '$lib/tramites/tramiteTypes';

async function loadLatestInboundForInterviniente(
	db: FirebaseFirestore.Firestore,
	tramiteId: string,
	interviniente: IntervinienteTramite
): Promise<{ timestampMs?: number; waConversationId?: string } | null> {
	const snap = await db
		.collection('tramites')
		.doc(tramiteId)
		.collection('bitacora')
		.orderBy('timestampMs', 'desc')
		.limit(25)
		.get();

	const inbounds = snap.docs
		.map((d) => d.data() as TramiteBitacoraEntry)
		.filter((e) => e.canal === 'whatsapp' && e.direccion === 'inbound');

	if (inbounds.length === 0) return null;

	const targetName = String(interviniente.nombre || '').trim().toLowerCase();
	const targetPhone = String(interviniente.phoneLast10 || interviniente.telefono || '')
		.replace(/\D/g, '')
		.slice(-10);

	const exactMatch = inbounds.find((e) => {
		const author = String(e.autorNombre || '').trim().toLowerCase();
		if (targetName && author && author === targetName) return true;
		if (targetPhone && author.replace(/\D/g, '').endsWith(targetPhone)) return true;
		return false;
	});

	if (exactMatch) {
		return {
			timestampMs: exactMatch.timestampMs,
			waConversationId: exactMatch.waConversationId
		};
	}

	// Si solo existe un autor inbound reciente en el expediente, usar como referencia
	const distinctAuthors = new Set(
		inbounds.map((e) => String(e.autorNombre || '').trim().toLowerCase()).filter(Boolean)
	);
	if (distinctAuthors.size <= 1) {
		return {
			timestampMs: inbounds[0].timestampMs,
			waConversationId: inbounds[0].waConversationId
		};
	}

	return null;
}

async function resolveContext(
	db: FirebaseFirestore.Firestore,
	tramiteId: string,
	intervinienteId: string
) {
	const tramiteSnap = await db.collection('tramites').doc(tramiteId).get();
	if (!tramiteSnap.exists) {
		return { error: 'Expediente no encontrado.', status: 404 as const };
	}

	const tramite = {
		id: tramiteSnap.id,
		...(tramiteSnap.data() as Omit<TramiteExpediente, 'id'>)
	};
	const interviniente = (tramite.intervinientes || []).find((i) => i.id === intervinienteId);
	if (!interviniente) {
		return { error: 'Interviniente no encontrado en el expediente.', status: 404 as const };
	}

	const phone = String(interviniente.telefono || interviniente.phoneLast10 || '').trim();
	const formattedPhone = formatPhoneForZernio(phone);
	if (formattedPhone.length < 10) {
		return {
			error: `El interviniente "${interviniente.nombre}" no tiene un teléfono válido.`,
			status: 400 as const
		};
	}

	let contactData: Record<string, unknown> | null = null;
	if (interviniente.contactId) {
		const cSnap = await db.collection('contacts').doc(interviniente.contactId).get();
		if (cSnap.exists) {
			contactData = (cSnap.data() || {}) as Record<string, unknown>;
		}
	}

	const latestBitacoraInbound = await loadLatestInboundForInterviniente(
		db,
		tramiteId,
		interviniente
	);

	const windowInfo = computeUnifiedWaWindow({
		contact: contactData
			? {
					waServiceWindowUntilMs: Number(contactData.waServiceWindowUntilMs || 0) || null,
					waWindowExpiresAtMs: Number(contactData.waWindowExpiresAtMs || 0) || null,
					waLastInboundMs: Number(contactData.waLastInboundMs || 0) || null,
					lastInboundMs: Number(contactData.lastInboundMs || 0) || null,
					waConversationId: (contactData.waConversationId as string | null) || null
				}
			: null,
		latestBitacoraInbound,
		nowMs: Date.now()
	});

	return {
		tramite,
		interviniente,
		phone,
		formattedPhone,
		contactData,
		window: windowInfo
	};
}

export const GET: RequestHandler = async ({ request, url }) => {
	const auth = await authorizeTramiteAdmin(request);
	if ('status' in auth) {
		return json({ ok: false, error: auth.error }, { status: auth.status });
	}

	const admin = getFirebaseAdmin();
	if (!admin?.db) {
		return json(
			{ ok: false, error: 'Firebase Admin no configurado en el servidor.' },
			{ status: 503 }
		);
	}

	const tramiteId = String(url.searchParams.get('tramiteId') || '').trim();
	const intervinienteId = String(url.searchParams.get('intervinienteId') || '').trim();
	if (!tramiteId || !intervinienteId) {
		return json({ ok: false, error: 'Faltan tramiteId o intervinienteId.' }, { status: 400 });
	}

	const ctx = await resolveContext(admin.db, tramiteId, intervinienteId);
	if ('error' in ctx) {
		return json({ ok: false, error: ctx.error }, { status: ctx.status });
	}

	return json({
		ok: true,
		window: ctx.window,
		phone: ctx.phone,
		waMeBaseUrl: buildWaMeUrl(ctx.phone, '')
	});
};

export const POST: RequestHandler = async ({ request }) => {
	const auth = await authorizeTramiteAdmin(request);
	if ('status' in auth) {
		return json({ ok: false, error: auth.error }, { status: auth.status });
	}

	const admin = getFirebaseAdmin();
	if (!admin?.db) {
		return json(
			{ ok: false, error: 'Firebase Admin no configurado en el servidor.' },
			{ status: 503 }
		);
	}

	let body: {
		tramiteId?: string;
		intervinienteId?: string;
		text?: string;
		requisitoIds?: string[];
		mode?: 'auto' | 'log_manual_wame';
	};
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 });
	}

	const tramiteId = String(body.tramiteId || '').trim();
	const intervinienteId = String(body.intervinienteId || '').trim();
	const cleanText = String(body.text || '').trim();
	const mode = body.mode === 'log_manual_wame' ? 'log_manual_wame' : 'auto';

	if (!tramiteId || !intervinienteId || !cleanText) {
		return json(
			{ ok: false, error: 'Debes indicar tramiteId, intervinienteId y texto del mensaje.' },
			{ status: 400 }
		);
	}

	const ctx = await resolveContext(admin.db, tramiteId, intervinienteId);
	if ('error' in ctx) {
		return json({ ok: false, error: ctx.error }, { status: ctx.status });
	}

	const waMeUrl = buildWaMeUrl(ctx.phone, cleanText);
	let wamid: string | null = null;
	let delivery: 'zernio_api' | 'wame_logged' = 'wame_logged';

	if (mode === 'auto') {
		if (!ctx.window.open) {
			return json(
				{
					ok: false,
					requiresWaMe: true,
					waMeUrl,
					window: ctx.window,
					error:
						'Ventana de 24h cerrada. Abre WhatsApp (wa.me) para enviar este mensaje sin riesgo anti-spam.'
				},
				{ status: 409 }
			);
		}

		try {
			const sendRes = await sendZernioMessage({
				to: ctx.formattedPhone,
				type: 'text',
				text: cleanText,
				contactId: ctx.interviniente.contactId || null,
				conversationId: ctx.window.conversationId,
				origin: 'crm_manual',
				actorId: auth.email || auth.actorId
			});
			wamid = sendRes.wamid || null;
			delivery = 'zernio_api';
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return json({ ok: false, error: msg, waMeUrl }, { status: 502 });
		}
	}

	const sentAtMs = Date.now();
	const bitId = `wa_out_${(wamid || `${sentAtMs}_${Math.random().toString(36).slice(2, 6)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)}`;
	const actorLabel = auth.email || auth.actorId || 'Admin ATAIR';

	const bitEntry: TramiteBitacoraEntry = {
		id: bitId,
		tramiteId,
		canal: 'whatsapp',
		direccion: 'outbound',
		autorNombre: actorLabel,
		autorRol: 'admin',
		texto: cleanText,
		timestampMs: sentAtMs,
		fechaIso: new Date(sentAtMs).toISOString(),
		...(ctx.window.conversationId ? { waConversationId: ctx.window.conversationId } : {}),
		...(wamid ? { messageId: wamid } : {}),
		esInterno: false
	};

	const writes: Promise<unknown>[] = [
		admin.db.collection('tramites').doc(tramiteId).collection('bitacora').doc(bitId).set(bitEntry)
	];

	if (ctx.interviniente.contactId) {
		const contactId = ctx.interviniente.contactId;
		const channelLabel = delivery === 'zernio_api' ? 'zernio_api' : 'whatsapp_wame';
		const actionLabel =
			delivery === 'zernio_api'
				? `WhatsApp Trámite (${ctx.tramite.folderName}): `
				: `WhatsApp manual Trámite (${ctx.tramite.folderName}): `;

		writes.push(
			admin.db
				.collection('contacts')
				.doc(contactId)
				.collection('binnacles')
				.doc(`tramite_${bitId}`)
				.set(
					{
						date: sentAtMs,
						createdAt: sentAtMs,
						timestamp: sentAtMs,
						to: contactId,
						action: actionLabel,
						comment: cleanText.slice(0, 300),
						direction: 'outbound',
						channel: channelLabel,
						messageId: wamid,
						actorId: actorLabel,
						tramiteId
					},
					{ merge: true }
				),
			admin.db.collection('binnacles').add({
				date: sentAtMs,
				to: contactId,
				comment: cleanText.slice(0, 220),
				action: actionLabel,
				channel: channelLabel,
				wamid
			}),
			admin.db.collection('contacts').doc(contactId).set({ lastContact: sentAtMs }, { merge: true })
		);
	}

	await Promise.allSettled(writes);

	return json({
		ok: true,
		delivery,
		wamid,
		bitacoraId: bitId,
		waMeUrl
	});
};
