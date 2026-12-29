import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { FieldValue } from 'firebase-admin/firestore';
import type { Contact } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { authorizeWhatsAppSendRequest } from '$lib/server/waSendCore';
import { getIsoWeekKey } from '$lib/server/evaV2Core';
import {
	CAPI_ATTRIBUTION_WINDOW_MS,
	buildMetaCapiEventId,
	type MetaCapiEventName
} from '$lib/server/metaCapiCore';
import {
	getZernioWhatsAppDataset,
	listZernioWhatsAppTemplates,
	provisionZernioWhatsAppDataset,
	sendZernioWhatsAppConversion
} from '$lib/server/metaCapiClient';

const ALLOWED_EVENTS = new Set<MetaCapiEventName>(['LeadSubmitted', 'QualifiedLead']);

export const POST: RequestHandler = async ({ request }) => {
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

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
	}

	const action = String(body.action || '').trim();
	const nowMs = Date.now();

	if (action === 'status') {
		const weekKey = getIsoWeekKey(nowMs);
		const [datasetRes, templatesRes, storedCapiSnap, runtimeSnap, telemetrySnap] =
			await Promise.all([
				getZernioWhatsAppDataset(),
				listZernioWhatsAppTemplates(),
				admin.db.collection('system_config').doc('meta_capi').get(),
				admin.db.collection('system_config').doc('eva_runtime').get(),
				admin.db.collection('system_config').doc(`eva_telemetry_${weekKey}`).get()
			]);

		const storedCapi = storedCapiSnap.exists ? (storedCapiSnap.data() || {}) : {};
		const runtime = runtimeSnap.exists ? (runtimeSnap.data() || {}) : {};
		const telemetry = telemetrySnap.exists ? (telemetrySnap.data() || {}) : {};

		return json({
			ok: true,
			datasetId: datasetRes.datasetId ?? null,
			storedDatasetId: storedCapi.metaCapiDatasetId ?? null,
			datasetError: datasetRes.error ?? null,
			templates: templatesRes.templates,
			templatesError: templatesRes.error ?? null,
			autonomyMode: String(runtime.autonomyMode || 'manual'),
			weekKey,
			telemetry
		});
	}

	if (action === 'provision_dataset') {
		const res = await provisionZernioWhatsAppDataset();
		if (res.ok && res.datasetId) {
			await admin.db
				.collection('system_config')
				.doc('meta_capi')
				.set(
					{
						metaCapiDatasetId: res.datasetId,
						provisionedAtMs: nowMs,
						provisionedBy: authCheck.actorId
					},
					{ merge: true }
				);
		}
		return json({
			ok: res.ok,
			status: res.status,
			datasetId: res.datasetId ?? null,
			error: res.error ?? null,
			raw: res.raw
		}, { status: res.ok ? 200 : res.status || 502 });
	}

	if (action === 'dispatch_event') {
		const contactId = String(body.contactId || '').trim();
		const eventName = String(body.eventName || '').trim() as MetaCapiEventName;
		const allowTestLead = body.allowTestLead === true;

		if (!contactId || !ALLOWED_EVENTS.has(eventName)) {
			return json(
				{
					ok: false,
					error: 'Invalid contactId or eventName (allowed: LeadSubmitted, QualifiedLead)'
				},
				{ status: 400 }
			);
		}

		const contactRef = admin.db.collection('contacts').doc(contactId);
		const snap = await contactRef.get();
		if (!snap.exists) {
			return json({ ok: false, error: 'Contact not found' }, { status: 404 });
		}

		const contact = snap.data() as Partial<Contact>;
		if (contact.isTestLead === true && !allowTestLead) {
			return json({ ok: false, error: 'Test lead excluded from Meta CAPI' }, { status: 400 });
		}

		const adEntryMs = Number(contact.waLastAdEntryMs || contact.waAdAttribution?.capturedAtMs || 0);
		if (adEntryMs <= 0 || nowMs - adEntryMs > CAPI_ATTRIBUTION_WINDOW_MS) {
			return json(
				{ ok: false, error: 'Missing CTWA attribution or outside 7-day window' },
				{ status: 400 }
			);
		}

		const eventId = buildMetaCapiEventId(contactId, adEntryMs, eventName);
		const convRes = await sendZernioWhatsAppConversion({
			eventName,
			eventId,
			conversationId: contact.waConversationId || null,
			phone: contact.telephon || (contact as any).phone || contact.phoneLast10 || null
		});

		const metaCapiPatch: Record<string, unknown> = {
			lastAdEntryMs: adEntryMs,
			lastEventId: eventId,
			lastEventName: eventName,
			lastDispatchedAtMs: nowMs,
			lastError: convRes.ok ? null : convRes.error || 'unknown_error'
		};
		if (convRes.ok && eventName === 'LeadSubmitted') {
			metaCapiPatch.leadSubmittedAtMs = nowMs;
		}
		if (convRes.ok && eventName === 'QualifiedLead') {
			metaCapiPatch.qualifiedLeadAtMs = nowMs;
		}

		const weekKey = getIsoWeekKey(nowMs);
		await Promise.allSettled([
			contactRef.set({ metaCapi: metaCapiPatch }, { merge: true }),
			contactRef.collection('binnacles').doc(`meta_capi_${eventName}_${nowMs}`).set({
				date: nowMs,
				createdAt: nowMs,
				timestamp: nowMs,
				to: contactId,
				action: `meta_capi_${eventName}`,
				comment: convRes.ok
					? `Evento Meta CAPI enviado (${eventName})`
					: `Error enviando Meta CAPI (${eventName}): ${convRes.error}`,
				actorType: authCheck.actorType,
				actorId: authCheck.actorId,
				auditStatus: convRes.ok ? 'ok' : 'needs_review',
				evidence: JSON.stringify({
					eventName,
					eventId,
					adEntryMs,
					status: convRes.status,
					eventsReceived: convRes.eventsReceived,
					eventsFailed: convRes.eventsFailed,
					error: convRes.error ?? null
				})
			}),
			admin.db
				.collection('system_config')
				.doc(`eva_telemetry_${weekKey}`)
				.set(
					{
						weekKey,
						updatedAtMs: nowMs,
						...(convRes.ok
							? eventName === 'LeadSubmitted'
								? { capiLeadSubmitted: FieldValue.increment(1) }
								: { capiQualifiedLead: FieldValue.increment(1) }
							: { capiErrors: FieldValue.increment(1) })
					},
					{ merge: true }
				)
		]);

		return json(
			{
				ok: convRes.ok,
				eventName,
				eventId,
				status: convRes.status,
				eventsReceived: convRes.eventsReceived,
				eventsFailed: convRes.eventsFailed,
				error: convRes.error ?? null
			},
			{ status: convRes.ok ? 200 : 502 }
		);
	}

	return json(
		{ ok: false, error: 'Invalid action (allowed: provision_dataset, dispatch_event)' },
		{ status: 400 }
	);
};
