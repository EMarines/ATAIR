import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeCronOrInternalRequest,
	processStagedIngestJob
} from '$lib/server/tramitesIngestCore';

export const config = { maxDuration: 60 };

export const POST: RequestHandler = async ({ request }) => {
	const auth = authorizeCronOrInternalRequest(request);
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

	let body: { jobId?: string };
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 });
	}

	const jobId = String(body.jobId || '').trim();
	if (!jobId) {
		return json({ ok: false, error: 'Falta jobId.' }, { status: 400 });
	}

	try {
		const result = await processStagedIngestJob({
			db: admin.db,
			bucket: admin.bucket,
			jobId,
			actorEmail: auth.actorId
		});
		return json(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
