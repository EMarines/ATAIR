import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeTramiteAdmin,
	JOBS_COLLECTION,
	processStagedIngestJob
} from '$lib/server/tramitesIngestCore';
import type { TramiteIngestJob } from '$lib/tramites/tramitesIngestUtils';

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

	const job = snap.data() as TramiteIngestJob;
	if (!job.tramiteId || (!job.driveFileId && !job.stagingPath)) {
		return json(
			{
				ok: false,
				error:
					'Este trabajo no tiene archivo en Drive/staging o expediente asignado para reintento automático.'
			},
			{ status: 400 }
		);
	}

	try {
		const result = await processStagedIngestJob({
			db: admin.db,
			bucket: admin.bucket,
			jobId,
			actorEmail: auth.email || auth.actorId
		});
		return json(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
