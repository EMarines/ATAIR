import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { pollGmailForActiveTramites } from '$lib/server/tramitesGmailCore';
import { authorizeCronOrInternalRequest } from '$lib/server/tramitesIngestCore';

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

	try {
		const summary = await pollGmailForActiveTramites(admin.db, admin.bucket);
		return json(summary);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
