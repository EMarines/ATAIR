import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { sendPushoverAlert } from '$lib/server/pushover';
import {
	authorizeCronOrInternalRequest,
	JOBS_COLLECTION
} from '$lib/server/tramitesIngestCore';
import { crearCatalogoMaestroInicial } from '$lib/tramites/catalogoBaseTramites';
import {
	buildTramiteAlertTodoDoc,
	evaluateTramiteAlerts,
	formatDailyPushoverSummary,
	getChihuahuaDateIso,
	shouldSkipExistingAlertTodo,
	type TramiteAlertItem
} from '$lib/tramites/tramitesAlertsAndWaUtils';
import type { ConfiguracionMaestraTramites, TramiteExpediente } from '$lib/tramites/tramiteTypes';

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

	const nowMs = Date.now();
	const todayIso = getChihuahuaDateIso(nowMs);

	try {
		const [maestraSnap, tramitesSnap, failedJobsSnap] = await Promise.all([
			admin.db.collection('tramites').doc('__config_maestra__').get(),
			admin.db.collection('tramites').get(),
			admin.db.collection(JOBS_COLLECTION).where('status', '==', 'failed').limit(10).get()
		]);

		const configMaestra: ConfiguracionMaestraTramites = maestraSnap.exists
			? (maestraSnap.data() as ConfiguracionMaestraTramites)
			: crearCatalogoMaestroInicial();

		let activeTramites = 0;
		const allAlerts: TramiteAlertItem[] = [];

		for (const docSnap of tramitesSnap.docs) {
			if (docSnap.id.startsWith('__')) continue;
			const data = docSnap.data() as Omit<TramiteExpediente, 'id'>;
			if ((data.estadoGeneral || 'activo') !== 'activo') continue;

			activeTramites += 1;
			const tramite: TramiteExpediente = { id: docSnap.id, ...data };
			const alerts = evaluateTramiteAlerts({
				tramite,
				configMaestra,
				nowMs,
				todayIso
			});
			allAlerts.push(...alerts);
		}

		let todosUpserted = 0;
		let todosSkippedCompleted = 0;

		for (const alert of allAlerts) {
			const { todoId, todo } = buildTramiteAlertTodoDoc(alert, nowMs);
			const todoRef = admin.db.collection('todos').doc(todoId);
			const existingSnap = await todoRef.get();
			const existingData = existingSnap.exists
				? (existingSnap.data() as Record<string, unknown>)
				: undefined;

			if (shouldSkipExistingAlertTodo(existingData)) {
				todosSkippedCompleted += 1;
				continue;
			}

			const payload = existingSnap.exists
				? {
						...todo,
						createdAt: existingData?.createdAt ?? nowMs
					}
				: todo;

			await todoRef.set(payload, { merge: true });
			todosUpserted += 1;
		}

		let pushoverSummarySent = false;
		if (allAlerts.length > 0) {
			const summary = formatDailyPushoverSummary(allAlerts);
			const pushRes = await sendPushoverAlert({
				title: summary.title,
				message: summary.message,
				priority: 0,
				url: 'https://atair.vercel.app/tramites',
				urlTitle: 'Abrir Trámites'
			});
			pushoverSummarySent = pushRes.sent;
		}

		const failedJobsCount = failedJobsSnap.size;
		let pushoverFailureSent = false;
		if (failedJobsCount > 0) {
			const pushFail = await sendPushoverAlert({
				title: 'ATAIR Trámites: Fallos pendientes en DLQ',
				message: `Hay ${failedJobsCount} trabajo(s) en estado failed pendientes de revisión/reintento en el Monitor de Salud.`,
				priority: 1,
				onlyPrimaryAdmin: true,
				url: 'https://atair.vercel.app/tramites',
				urlTitle: 'Abrir Monitor Trámites'
			});
			pushoverFailureSent = pushFail.sent;
		}

		return json({
			ok: true,
			dateIso: todayIso,
			activeTramites,
			alertsFound: allAlerts.length,
			todosUpserted,
			todosSkippedCompleted,
			failedJobsCount,
			pushoverSummarySent,
			pushoverFailureSent
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
