import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { FieldValue } from 'firebase-admin/firestore';
import type { Contact, Property } from '$lib/types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { normalizeProperty } from '$lib/functions/normalizeProperty';
import { verifyInternalSecret } from '$lib/server/evaRespondCore';
import { getIsoWeekKey } from '$lib/server/evaV2Core';
import { sendPushoverAlert } from '$lib/server/pushover';
import {
	buildBehavioralPushoverPayload,
	buildBehavioralUrgentTodo,
	evaluateBehavioralProposalView,
	sanitizePropertyMapKey
} from '$lib/server/behavioralAlertsCore';

function checkAuthError(request: Request): { status: 401 | 503; error: string } | null {
	const behavioralSecret = env.BEHAVIORAL_ALERTS_SECRET?.trim();
	const internalSecret = env.ATAIR_INTERNAL_API_SECRET?.trim();
	if (!behavioralSecret && !internalSecret) {
		return { status: 503, error: 'Behavioral alerts secret not configured' };
	}

	const providedBehavioral = request.headers.get('x-behavioral-secret');
	const providedInternal = request.headers.get('x-internal-secret');

	if (behavioralSecret && verifyInternalSecret(providedBehavioral, behavioralSecret)) {
		return null;
	}
	if (internalSecret && verifyInternalSecret(providedInternal, internalSecret)) {
		return null;
	}
	return { status: 401, error: 'Unauthorized' };
}

export const POST: RequestHandler = async ({ request }) => {
	const authError = checkAuthError(request);
	if (authError) {
		return json({ ok: false, error: authError.error }, { status: authError.status });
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
	const rawPropertyId = String(body.propertyId || '').trim();
	if (!contactId || contactId.length > 128 || !rawPropertyId || rawPropertyId.length > 128) {
		return json({ ok: false, error: 'Missing or invalid contactId/propertyId' }, { status: 400 });
	}

	const nowMs = Date.now();
	const contactRef = admin.db.collection('contacts').doc(contactId);
	const contactSnap = await contactRef.get();
	if (!contactSnap.exists) {
		return json({ ok: true, status: 'skipped_missing_contact' });
	}

	const contact = contactSnap.data() as Partial<Contact>;
	const evalResult = evaluateBehavioralProposalView({
		contact,
		propertyId: rawPropertyId,
		nowMs
	});

	if (!evalResult.eligible) {
		return json({
			ok: true,
			status: 'skipped_ineligible',
			badge: evalResult.badge,
			reason: evalResult.ineligibleReason
		});
	}

	if (evalResult.isDuplicateReload) {
		return json({
			ok: true,
			status: 'skipped_duplicate_reload',
			propertyId: evalResult.propertyKey,
			viewCount: evalResult.viewCount
		});
	}

	let property: Partial<Property> | null = null;
	try {
		const byId = await admin.db.collection('properties').doc(rawPropertyId).get();
		if (byId.exists) {
			property = normalizeProperty(byId.data(), byId.id);
		} else {
			const upperId = rawPropertyId.toUpperCase();
			const byPub = await admin.db
				.collection('properties')
				.where('public_id', '==', upperId)
				.limit(1)
				.get();
			if (!byPub.empty) {
				property = normalizeProperty(byPub.docs[0].data(), byPub.docs[0].id);
			}
		}
	} catch (err) {
		console.warn('[Behavioral Alerts] Error cargando propiedad:', err);
	}

	const propKey = sanitizePropertyMapKey(property?.public_id || rawPropertyId);
	const weekKey = getIsoWeekKey(nowMs);
	const telemetryPayload: Record<string, unknown> = {
		weekKey,
		updatedAtMs: nowMs,
		proposalViewsTotal: FieldValue.increment(1),
		...(evalResult.shouldAlert
			? {
					behavioralAlertsFired: FieldValue.increment(1),
					...(evalResult.reasons.includes('reopen')
						? { behavioralReopens: FieldValue.increment(1) }
						: {}),
					...(evalResult.reasons.includes('dormant_revival')
						? { behavioralDormantRevivals: FieldValue.increment(1) }
						: {})
				}
			: {})
	};

	const writes: Promise<unknown>[] = [
		contactRef.set(
			{
				behavioralAlerts: evalResult.nextBehavioralState,
				lastProposalViewedAt: nowMs,
				lastProposalPropertyId: propKey
			},
			{ merge: true }
		),
		admin.db
			.collection('system_config')
			.doc(`eva_telemetry_${weekKey}`)
			.set(telemetryPayload, { merge: true })
	];

	let taskId: string | null = null;
	let pushoverResult: { sent: boolean; recipientsSent: number; skippedReason?: string } | null = null;

	if (evalResult.shouldAlert) {
		const urgent = buildBehavioralUrgentTodo({
			contactId,
			contact,
			property,
			propertyId: propKey,
			evalResult,
			nowMs
		});
		taskId = urgent.taskId;

		const pushoverPayload = buildBehavioralPushoverPayload({
			contactId,
			contact,
			property,
			propertyId: propKey,
			evalResult
		});

		writes.push(
			admin.db.collection('todos').doc(urgent.taskId).set(urgent.todo, { merge: true }),
			contactRef.collection('binnacles').doc(`proposal_view_${nowMs}`).set({
				date: nowMs,
				createdAt: nowMs,
				timestamp: nowMs,
				to: contactId,
				action: 'proposal_view_hot',
				comment: `Señal caliente en ficha ${propKey} (${evalResult.alertReasonKey}, vista #${evalResult.viewCount}, dormido ${evalResult.daysDormant}d)`,
				actorType: 'system',
				actorId: 'behavioral_alerts',
				auditStatus: 'ok',
				evidence: JSON.stringify({
					propertyId: propKey,
					reasons: evalResult.reasons,
					alertReasonKey: evalResult.alertReasonKey,
					viewCount: evalResult.viewCount,
					daysDormant: evalResult.daysDormant,
					pushoverPriority: evalResult.pushoverPriority,
					isQuietHours: evalResult.isQuietHours,
					taskId: urgent.taskId
				})
			}),
			sendPushoverAlert(pushoverPayload).then((res) => {
				pushoverResult = res;
			})
		);
	}

	await Promise.allSettled(writes);

	return json({
		ok: true,
		status: evalResult.shouldAlert ? 'alert_dispatched' : 'view_recorded',
		propertyId: propKey,
		viewCount: evalResult.viewCount,
		daysDormant: evalResult.daysDormant,
		reasons: evalResult.reasons,
		cooldownActive: evalResult.cooldownActive,
		taskId,
		pushover: pushoverResult
	});
};
