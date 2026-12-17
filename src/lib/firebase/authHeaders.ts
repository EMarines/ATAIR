import { auth } from '$lib/firebase_toggle';

/**
 * Construye headers JSON incluyendo `Authorization: Bearer <Firebase ID Token>`
 * cuando existe un usuario real (no anónimo) autenticado en Firebase Auth.
 */
export async function getFirebaseAuthHeaders(): Promise<Record<string, string>> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json'
	};

	try {
		const user = auth?.currentUser;
		if (user && !user.isAnonymous) {
			const token = await user.getIdToken();
			if (token) {
				headers.Authorization = `Bearer ${token}`;
			}
		}
	} catch (err) {
		console.warn('[AuthHeaders] No se pudo obtener Firebase ID Token:', err);
	}

	return headers;
}
