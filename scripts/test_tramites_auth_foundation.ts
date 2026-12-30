import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`PASS: ${name}`);
}

const ROOT = process.cwd();
const authManagerSrc = fs.readFileSync(path.join(ROOT, 'src/lib/firebase/authManager.ts'), 'utf8');
const loginSrc = fs.readFileSync(path.join(ROOT, 'src/routes/login/+page.svelte'), 'utf8');
const tramitesPageSrc = fs.readFileSync(path.join(ROOT, 'src/routes/tramites/+page.svelte'), 'utf8');
const rulesSrc = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
const envExampleSrc = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');

const EXPECTED_ADMINS = [
	'matchhomebr@gmail.com',
	'emarines@live.com.mx',
	'cla-ve@hotmail.com'
];

const REMOVED_ADMINS = [
	'matchhome@hotmail.com',
	'marines.enrique@gmail.com',
	'enrique@matchhome.net',
	'director@matchhome.net'
];

test('1. ADMIN_EMAILS contiene exactamente los 3 correos autorizados', () => {
	const match = authManagerSrc.match(/export const ADMIN_EMAILS\s*=\s*\[([\s\S]*?)\];/);
	assert.ok(match, 'Debe existir ADMIN_EMAILS en authManager.ts');
	const emails = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) =>
		m[1].toLowerCase().trim()
	);
	assert.deepEqual(emails, EXPECTED_ADMINS);
	for (const removed of REMOVED_ADMINS) {
		assert.ok(!emails.includes(removed), `No debe incluir correo retirado: ${removed}`);
	}
});

test('2. authManager.ts usa isEmailAdmin (sin .includes sensible a mayúsculas)', () => {
	assert.ok(!authManagerSrc.includes('ADMIN_EMAILS.includes('), 'No debe usar ADMIN_EMAILS.includes');
	const calls = authManagerSrc.match(/const isAdmin = isEmailAdmin\(user\.email\);/g) || [];
	assert.ok(calls.length >= 3, `Se esperaban >= 3 llamadas isEmailAdmin(user.email), encontradas: ${calls.length}`);
});

test('3. authManager.ts purga sesión anónima y caché fantasma en producción (!isSandbox)', () => {
	assert.ok(authManagerSrc.includes('if (!isSandbox && user.isAnonymous)'), 'Debe descartar sesión anónima en prod');
	assert.ok(authManagerSrc.includes('if (isSandbox && cached &&'), 'Solo conservar caché admin en sandbox');
	assert.ok(
		authManagerSrc.includes("if (!isSandbox) {\n    console.warn('⚠️ [AuthManager] quickAdminLogin deshabilitado"),
		'quickAdminLogin debe bloquearse en prod'
	);
	assert.ok(
		authManagerSrc.includes("parsed?.uid === 'admin-enrique-marines'"),
		'Debe purgar caché vieja de quickAdminLogin en prod'
	);
});

test('4. login/+page.svelte oculta y bloquea btn-quick-admin en producción', () => {
	assert.ok(loginSrc.includes("import { isSandbox } from '$lib/firebase_toggle'"), 'Debe importar isSandbox');
	assert.ok(loginSrc.includes('{#if isSandbox}'), 'Debe condicionar quick-admin-box con isSandbox');
	assert.ok(loginSrc.includes('if (!isSandbox) return;'), 'handleQuickAdmin debe bloquearse en prod');
});

test('5. /tramites/+page.svelte no auto-inyecta expedientes locales en producción', () => {
	assert.ok(tramitesPageSrc.includes("import { isSandbox } from '$lib/firebase_toggle'"), 'Debe importar isSandbox');
	assert.ok(
		tramitesPageSrc.includes('tramites = isSandbox ? localCacheExpedientes : [];'),
		'No debe caer en expedientes locales falsos en prod'
	);
	assert.ok(tramitesPageSrc.includes('href="/login"'), 'Debe ofrecer enlace a /login ante error de permisos');
});

test('6. firestore.rules restringe /tramites, /bitacora y /tramites_ingest_jobs', () => {
	assert.ok(rulesSrc.includes('function isAdminEmail()'), 'Debe definir isAdminEmail()');
	for (const mail of EXPECTED_ADMINS) {
		assert.ok(rulesSrc.includes(`'${mail}'`), `firestore.rules debe incluir ${mail}`);
	}
	for (const removed of REMOVED_ADMINS) {
		assert.ok(!rulesSrc.includes(`'${removed}'`), `firestore.rules no debe incluir ${removed}`);
	}
	assert.ok(
		/match \/tramites\/\{tramiteId\}\s*\{\s*allow read, write: if isAdminEmail\(\);/.test(rulesSrc),
		'/tramites/{tramiteId} debe requerir isAdminEmail()'
	);
	assert.ok(
		/match \/bitacora\/\{entryId\}\s*\{\s*allow read, write: if isAdminEmail\(\);/.test(rulesSrc),
		'/tramites/{tramiteId}/bitacora/{entryId} debe requerir isAdminEmail()'
	);
	assert.ok(
		/match \/tramites_ingest_jobs\/\{jobId\}\s*\{\s*allow read, write: if false;/.test(rulesSrc),
		'/tramites_ingest_jobs/{jobId} debe ser server-only'
	);
});

test('7. .env.example documenta ATAIR_ADMIN_EMAILS exacto y variables requeridas', () => {
	assert.ok(
		envExampleSrc.includes('ATAIR_ADMIN_EMAILS=matchhomebr@gmail.com,emarines@live.com.mx,cla-ve@hotmail.com'),
		'.env.example debe contener los 3 correos exactos'
	);
	for (const key of [
		'FIREBASE_PROJECT_ID=',
		'ATAIR_INTERNAL_API_SECRET=',
		'GOOGLE_OAUTH_CLIENT_ID=',
		'GOOGLE_OAUTH_CLIENT_SECRET=',
		'GOOGLE_OAUTH_REFRESH_TOKEN=',
		'GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID=',
		'GEMINI_API_KEY=',
		'ZERNIO_API_KEY=',
		'ZERNIO_ACCOUNT_ID=',
		'PUSHOVER_APP_TOKEN=',
		'PUSHOVER_USER_ENRIQUE='
	]) {
		assert.ok(envExampleSrc.includes(key), `.env.example debe incluir ${key}`);
	}
});

console.log(`\n${passed}/${passed} tests PASS (TASK-001 Foundation & Auth)`);
