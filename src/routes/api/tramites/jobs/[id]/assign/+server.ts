import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeTramiteAdmin,
	JOBS_COLLECTION,
	processStagedIngestJob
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

	let body: { tramiteId?: string; requisitoId?: string };
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 });
	}

	const tramiteId = String(body.tramiteId || '').trim();
	const requisitoId = body.requisitoId ? String(body.requisitoId).trim() : undefined;
	if (!tramiteId) {
		return json({ ok: false, error: 'Debes seleccionar un expediente destino.' }, { status: 400 });
	}

	const [jobSnap, tramiteSnap] = await Promise.all([
		admin.db.collection(JOBS_COLLECTION).doc(jobId).get(),
		admin.db.collection('tramites').doc(tramiteId).get()
	]);

	if (!jobSnap.exists) {
		return json({ ok: false, error: 'Trabajo no encontrado.' }, { status: 404 });
	}
	if (!tramiteSnap.exists) {
		return json({ ok: false, error: 'Expediente destino no encontrado.' }, { status: 404 });
	}

	try {
		const result = await processStagedIngestJob({
			db: admin.db,
			bucket: admin.bucket,
			jobId,
			overrideTramiteId: tramiteId,
			overrideRequisitoId: requisitoId,
			actorEmail: auth.email || auth.actorId
		});
		return json(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
