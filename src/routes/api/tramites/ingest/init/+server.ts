import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeTramiteAdmin,
	createOrUpdateIngestJob,
	ensureTramiteDriveFolder,
	getGoogleAccessToken,
	getTramitesEnvReadiness,
	initDriveResumableUpload,
	MAX_DRIVE_UPLOAD_BYTES
} from '$lib/server/tramitesIngestCore';
import { sanitizeDriveFolderName } from '$lib/tramites/motorRequisitos';
import { buildImmutableTramiteFilename } from '$lib/tramites/pdfImageConverter';

export const POST: RequestHandler = async ({ request }) => {
	const auth = await authorizeTramiteAdmin(request);
	if ('status' in auth) {
		return json({ ok: false, error: auth.error }, { status: auth.status });
	}

	const readiness = getTramitesEnvReadiness();
	if (!readiness.driveConfigured) {
		return json(
			{
				ok: false,
				code: 'drive_not_configured',
				error: 'Google Drive OAuth2 aún no configurado (completar TASK-005).',
				missingVars: readiness.missingDriveVars
			},
			{ status: 503 }
		);
	}

	const admin = getFirebaseAdmin();
	if (!admin?.db) {
		return json(
			{ ok: false, error: 'Firebase Admin no configurado en el servidor.' },
			{ status: 503 }
		);
	}

	let body: {
		tramiteId?: string;
		fileName?: string;
		mimeType?: string;
		sizeBytes?: number;
		requisitoId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 });
	}

	const tramiteId = String(body.tramiteId || '').trim();
	const fileName = String(body.fileName || '').trim();
	const mimeType = String(body.mimeType || 'application/pdf').trim() || 'application/pdf';
	const sizeBytes = Number(body.sizeBytes || 0);
	const requisitoId = body.requisitoId ? String(body.requisitoId).trim() : undefined;

	if (!tramiteId || !fileName) {
		return json({ ok: false, error: 'tramiteId y fileName son obligatorios.' }, { status: 400 });
	}
	if (Number.isFinite(sizeBytes) && sizeBytes > MAX_DRIVE_UPLOAD_BYTES) {
		return json(
			{ ok: false, error: 'El archivo excede el límite máximo permitido de 50 MB.' },
			{ status: 400 }
		);
	}

	try {
		const tramiteRef = admin.db.collection('tramites').doc(tramiteId);
		const snap = await tramiteRef.get();
		if (!snap.exists) {
			return json({ ok: false, error: 'Expediente no encontrado.' }, { status: 404 });
		}
		const data = snap.data() as {
			folderName?: string;
			driveFolderId?: string;
			driveFolderUrl?: string;
		};

		const rootFolderId = env.GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID!.trim();
		const sanitizedFolder = sanitizeDriveFolderName(data.folderName || tramiteId);
		const safeFileName = buildImmutableTramiteFilename(requisitoId, fileName);

		const accessToken = await getGoogleAccessToken(admin.db);
		const { folderId, folderUrl } = await ensureTramiteDriveFolder(
			accessToken,
			rootFolderId,
			sanitizedFolder,
			data.driveFolderId
		);

		if (folderId !== data.driveFolderId || folderUrl !== data.driveFolderUrl) {
			await tramiteRef.update({
				driveFolderId: folderId,
				driveFolderUrl: folderUrl,
				updatedAt: Date.now()
			});
		}

		const { uploadUrl } = await initDriveResumableUpload({
			accessToken,
			folderId,
			fileName: safeFileName,
			mimeType,
			origin: request.headers.get('origin')
		});

		const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
		await createOrUpdateIngestJob(admin.db, jobId, {
			status: 'queued',
			source: 'manual',
			tramiteId,
			...(requisitoId ? { requisitoId } : {}),
			fileName: safeFileName,
			mimeType,
			...(Number.isFinite(sizeBytes) && sizeBytes > 0 ? { sizeBytes } : {}),
			createdBy: auth.actorId,
			createdAt: Date.now()
		});

		return json({
			ok: true,
			jobId,
			uploadUrl,
			folderId,
			folderUrl,
			safeFileName
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return json({ ok: false, error: message }, { status: 500 });
	}
};
