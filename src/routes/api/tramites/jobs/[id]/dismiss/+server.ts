import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeTramiteAdmin,
	createOrUpdateIngestJob,
	JOBS_COLLECTION
} from '$lib/server/tramitesIngestCore';

export const POST: RequestHandler = async ({ params, request }) => {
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

	const jobId = String(params.id || '').trim();
	if (!jobId) {
		return json({ ok: false, error: 'ID de trabajo inválido.' }, { status: 400 });
	}

	const snap = await admin.db.collection(JOBS_COLLECTION).doc(jobId).get();
	if (!snap.exists) {
		return json({ ok: false, error: 'Trabajo no encontrado.' }, { status: 404 });
	}

	await createOrUpdateIngestJob(admin.db, jobId, {
		status: 'dismissed',
		dismissedBy: auth.actorId
	});

	return json({ ok: true, jobStatus: 'dismissed' });
};
