import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { authorizeTramiteAdmin, processCompletedDriveUpload } from '$lib/server/tramitesIngestCore';

export const config = { maxDuration: 60 };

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
		jobId?: string;
		tramiteId?: string;
		driveFileId?: string;
		driveWebViewLink?: string;
		fileName?: string;
		requisitoId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 });
	}

	const jobId = String(body.jobId || '').trim();
	const tramiteId = String(body.tramiteId || '').trim();
	const driveFileId = String(body.driveFileId || '').trim();

	if (!jobId || !tramiteId || !driveFileId) {
		return json(
			{ ok: false, error: 'jobId, tramiteId y driveFileId son obligatorios.' },
			{ status: 400 }
		);
	}

	try {
		const result = await processCompletedDriveUpload({
			db: admin.db,
			tramiteId,
			jobId,
			driveFileId,
			driveWebViewLink: body.driveWebViewLink,
			fileName: body.fileName,
			explicitRequisitoId: body.requisitoId,
			actorEmail: auth.email || auth.actorId
		});
		return json(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
