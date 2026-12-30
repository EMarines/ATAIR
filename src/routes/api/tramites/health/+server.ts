import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeTramiteAdmin,
	getTramitesEnvReadiness,
	JOBS_COLLECTION
} from '$lib/server/tramitesIngestCore';
import type { TramiteHealthSnapshot, TramiteIngestJob } from '$lib/tramites/tramitesIngestUtils';

export const GET: RequestHandler = async ({ request }) => {
	const auth = await authorizeTramiteAdmin(request);
	if ('status' in auth) {
		return json({ ok: false, error: auth.error }, { status: auth.status });
	}

	const readiness = getTramitesEnvReadiness();
	const admin = getFirebaseAdmin();
	if (!admin?.db) {
		return json(
			{ ok: false, error: 'Firebase Admin no configurado en el servidor.' },
			{ status: 503 }
		);
	}

	try {
		const healthSnap = await admin.db.collection('system_config').doc('tramites_health').get();
		const rawHealth = healthSnap.exists
			? (healthSnap.data() as Partial<TramiteHealthSnapshot>)
			: {};

		const health: TramiteHealthSnapshot = {
			driveOauth: rawHealth.driveOauth || {
				status: readiness.driveConfigured ? 'idle' : 'not_configured',
				message: readiness.driveConfigured ? 'Listo para conectar' : 'Pendiente TASK-005'
			},
			gmailPoll: rawHealth.gmailPoll || {
				status: readiness.gmailConfigured ? 'idle' : 'not_configured',
				message: readiness.gmailConfigured ? 'Listo para cron 15m' : 'Pendiente TASK-005 / TASK-008'
			},
			whatsappZernio: rawHealth.whatsappZernio || {
				status: readiness.whatsappConfigured ? 'idle' : 'not_configured',
				message: readiness.whatsappConfigured ? 'API Key presente (Fase B)' : 'Sin ZERNIO_API_KEY'
			},
			geminiIa: rawHealth.geminiIa || {
				status: readiness.geminiConfigured ? 'idle' : 'not_configured',
				message: readiness.geminiConfigured ? 'Listo para lectura PDF' : 'Falta GEMINI_API_KEY'
			},
			updatedAt: rawHealth.updatedAt || Date.now()
		};

		const jobsSnap = await admin.db
			.collection(JOBS_COLLECTION)
			.orderBy('updatedAt', 'desc')
			.limit(40)
			.get();

		const jobs: TramiteIngestJob[] = jobsSnap.docs.map((d) => ({
			id: d.id,
			...(d.data() as Omit<TramiteIngestJob, 'id'>)
		}));

		const counts = {
			failed: jobs.filter((j) => j.status === 'failed').length,
			needsReview: jobs.filter((j) => j.status === 'needs_review').length,
			queued: jobs.filter((j) => j.status === 'queued' || j.status === 'processing').length,
			ok: jobs.filter((j) => j.status === 'ok').length
		};

		return json({
			ok: true,
			health,
			readiness,
			jobs,
			counts
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
