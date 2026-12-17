import { env } from '$env/dynamic/private';
import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import type { Bucket } from '@google-cloud/storage';

export interface FirebaseAdminContext {
  app: App;
  db: Firestore;
  auth: Auth;
  bucket: Bucket;
  projectId: string;
  storageBucket: string;
}

const ADMIN_APP_NAME = 'atair-admin';

function resolveDefaultStorageBucket(projectId: string): string {
  if (env.FIREBASE_STORAGE_BUCKET?.trim()) {
    return env.FIREBASE_STORAGE_BUCKET.trim();
  }
  return projectId === 'matchhome-crm-46de4'
    ? 'matchhome-crm-46de4.firebasestorage.app'
    : `${projectId}.appspot.com`;
}

let cachedContext: FirebaseAdminContext | null = null;

/**
 * Inicializa (de forma perezosa y segura) Firebase Admin SDK para rutas de servidor.
 * Retorna `null` si faltan credenciales de servicio en variables de entorno privadas.
 */
export function getFirebaseAdmin(): FirebaseAdminContext | null {
  if (cachedContext) return cachedContext;

  const projectId = env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }

  const storageBucket = resolveDefaultStorageBucket(projectId);
  const existing = getApps().find((a) => a.name === ADMIN_APP_NAME);
  const app =
    existing ??
    initializeApp(
      {
        credential: cert({
          projectId,
          clientEmail,
          privateKey
        }),
        storageBucket
      },
      ADMIN_APP_NAME
    );

  const db = getFirestore(app);
  const auth = getAuth(app);
  const bucket = getStorage(app).bucket(storageBucket);

  cachedContext = {
    app,
    db,
    auth,
    bucket,
    projectId,
    storageBucket
  };
  return cachedContext;
}

const initialCtx = getFirebaseAdmin();
export const adminDb: Firestore | null = initialCtx?.db ?? null;
export const adminAuth: Auth | null = initialCtx?.auth ?? null;
export const adminBucket: Bucket | null = initialCtx?.bucket ?? null;
