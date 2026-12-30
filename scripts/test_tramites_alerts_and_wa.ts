import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { crearCatalogoMaestroInicial } from '../src/lib/tramites/catalogoBaseTramites';
import {
	buildTramiteAlertTodoDoc,
	buildTramiteWhatsAppDraft,
	buildWaMeUrl,
	computeUnifiedWaWindow,
	evaluateTramiteAlerts,
	formatDailyPushoverSummary,
	getChihuahuaDateIso,
	getChihuahuaToday10AmMs,
	shouldSkipExistingAlertTodo
} from '../src/lib/tramites/tramitesAlertsAndWaUtils';
import type { TramiteExpediente } from '../src/lib/tramites/tramiteTypes';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`PASS ${passed}: ${name}`);
}

const configMaestra = crearCatalogoMaestroInicial();
const espinozaRaw = JSON.parse(
	fs.readFileSync(
		path.join(process.cwd(), 'static/tramites/Espinoza - Muñoz/expediente.json'),
		'utf8'
	)
) as TramiteExpediente;
const herreraRaw = JSON.parse(
	fs.readFileSync(
		path.join(process.cwd(), 'static/tramites/Herrera-Caro/expediente.json'),
		'utf8'
	)
) as TramiteExpediente;

test('getChihuahuaDateIso & getChihuahuaToday10AmMs compute numeric epoch ms in CST (-06:00)', () => {
	// 2026-12-30T14:30:00Z = 2026-12-30 08:30 Chihuahua
	const nowMs = Date.parse('2026-12-30T14:30:00Z');
	assert.equal(getChihuahuaDateIso(nowMs), '2026-12-30');
	const tenAmMs = getChihuahuaToday10AmMs(nowMs);
	assert.equal(typeof tenAmMs, 'number');
	assert.equal(tenAmMs, Date.parse('2026-12-30T16:00:00Z'));
});

test('computeUnifiedWaWindow unifies contact + bitacora timestamps accurately', () => {
	const nowMs = Date.parse('2026-12-30T16:00:00Z');
	const recentBitMs = nowMs - 2 * 3600_000; // 2h ago -> 22h left

	const openFromBit = computeUnifiedWaWindow({
		contact: {
			waServiceWindowUntilMs: nowMs - 3600_000 // expired
		},
		latestBitacoraInbound: {
			timestampMs: recentBitMs,
			waConversationId: 'conv_bit_99'
		},
		nowMs
	});
	assert.equal(openFromBit.open, true);
	assert.equal(openFromBit.conversationId, 'conv_bit_99');
	assert.ok(openFromBit.remainingMinutes >= 1319 && openFromBit.remainingMinutes <= 1321);

	const closedAll = computeUnifiedWaWindow({
		contact: {
			waLastInboundMs: nowMs - 30 * 3600_000
		},
		latestBitacoraInbound: {
			timestampMs: nowMs - 48 * 3600_000
		},
		nowMs
	});
	assert.equal(closedAll.open, false);
	assert.equal(closedAll.remainingMinutes, 0);
});

test('buildWaMeUrl prepends 52 for 10-digit Mexican phones and encodes text', () => {
	const url = buildWaMeUrl('614-123-4567', 'Hola Jorge, falta INE.');
	assert.equal(url, 'https://wa.me/526141234567?text=Hola%20Jorge%2C%20falta%20INE.');
});

test('buildTramiteWhatsAppDraft avoids leaking financial/private fields', () => {
	const exp: TramiteExpediente = {
		...espinozaRaw,
		financiero: {
			...espinozaRaw.financiero,
			comisionInmobiliariaPactada: 98765,
			honorarioFijo: 45000
		}
	};
	const draft = buildTramiteWhatsAppDraft({
		tramite: exp,
		interviniente: {
			id: 'i1',
			rol: 'comprador',
			nombre: 'Jorge Espinoza',
			telefono: '6141112222'
		},
		requisitosPendientes: [
			{ concepto: 'Acta de nacimiento real', parte: 'comprador' },
			{ concepto: 'Cédula catastral', parte: 'inmueble' }
		]
	});
	assert.ok(draft.includes('Jorge'));
	assert.ok(draft.includes('Acta de nacimiento real'));
	assert.ok(!draft.includes('98765'));
	assert.ok(!draft.includes('45000'));
	assert.ok(!draft.toLowerCase().includes('clabe'));
	assert.ok(!draft.toLowerCase().includes('comisión'));
});

test('evaluateTramiteAlerts catches expired docs, blocked steps, and stale en_curso steps (ignoring completed)', () => {
	const nowMs = Date.parse('2026-12-30T14:30:00Z');
	const testExp: TramiteExpediente = {
		...herreraRaw,
		id: 'exp-herrera-test',
		estadoGeneral: 'activo',
		controlChecklist: {
			...(herreraRaw.controlChecklist || {}),
			DOC_VEND_CFE_LUZ: {
				estado: 'validado_sistema',
				fechaEmisionDocumento: '2026-08-01' // > 90 días -> vencido
			}
		},
		pasos: [
			{
				id: 'p_block',
				orden: 1,
				titulo: 'Apeo y Deslinde',
				descripcion: '',
				responsable: 'Perito',
				duracionEstimadaDias: 10,
				estado: 'bloqueado',
				motivoBloqueo: 'Falta firma de colindante',
				fechaRevisionBloqueo: '2026-12-28',
				esPersonalizado: true
			},
			{
				id: 'p_stale',
				orden: 2,
				titulo: 'Integración de expediente',
				descripcion: '',
				responsable: 'Admin',
				duracionEstimadaDias: 5,
				estado: 'en_curso',
				estadoActualizadoEn: nowMs - 7 * 86_400_000,
				esPersonalizado: true
			},
			{
				id: 'p_done',
				orden: 3,
				titulo: 'Firma promesa',
				descripcion: '',
				responsable: 'Admin',
				duracionEstimadaDias: 1,
				estado: 'completado',
				estadoActualizadoEn: nowMs - 30 * 86_400_000,
				esPersonalizado: true
			}
		]
	};

	const alerts = evaluateTramiteAlerts({
		tramite: testExp,
		configMaestra,
		nowMs,
		todayIso: '2026-12-30'
	});

	assert.ok(alerts.some((a) => a.kind === 'doc_vencido' && a.itemId.includes('CFE_LUZ')));
	assert.ok(alerts.some((a) => a.kind === 'paso_bloqueado' && a.itemId === 'paso_p_block'));
	assert.ok(alerts.some((a) => a.kind === 'paso_estancado' && a.itemId === 'paso_p_stale'));
	assert.ok(!alerts.some((a) => a.itemId === 'paso_p_done'));

	const { todoId, todo } = buildTramiteAlertTodoDoc(alerts[0], nowMs);
	assert.ok(todoId.startsWith('tramite_alert_'));
	assert.equal(typeof todo.endTask, 'number');
	assert.equal(todo.source, 'atair_tramites');
	assert.equal(todo.isCompleted, false);

	assert.equal(shouldSkipExistingAlertTodo({ isCompleted: true }), true);
	assert.equal(shouldSkipExistingAlertTodo({ isCompleted: false }), false);
	assert.equal(shouldSkipExistingAlertTodo(undefined), false);
});

test('formatDailyPushoverSummary caps message length under 1024 chars', () => {
	const many = Array.from({ length: 40 }, (_, i) => ({
		tramiteId: `t_${i}`,
		tramiteLabel: `Expediente Muy Largo Número ${i}`,
		itemId: `item_${i}`,
		kind: 'doc_vencido' as const,
		severity: i % 2 === 0 ? ('critica' as const) : ('advertencia' as const),
		titulo: `Documento vencido requiere actualización urgente número ${i}`,
		detalle: 'Detalle'
	}));
	const summary = formatDailyPushoverSummary(many);
	assert.ok(summary.title.length <= 120);
	assert.ok(summary.message.length <= 950);
	assert.ok(summary.message.includes('más en /tramites'));
});

test('Static regressions: health-cron, send-whatsapp, workflow schedule, and split:false', () => {
	const root = path.resolve(process.cwd());
	const healthCronSrc = fs.readFileSync(
		path.join(root, 'src/routes/api/tramites/health-cron/+server.ts'),
		'utf8'
	);
	assert.ok(healthCronSrc.includes("if ('status' in auth)"));
	assert.ok(!healthCronSrc.includes('maxDuration'), 'health-cron must not create extra 60s function bundle');
	assert.ok(healthCronSrc.includes('onlyPrimaryAdmin: true'));
	assert.ok(healthCronSrc.includes('shouldSkipExistingAlertTodo'));

	const sendWaSrc = fs.readFileSync(
		path.join(root, 'src/routes/api/tramites/send-whatsapp/+server.ts'),
		'utf8'
	);
	assert.ok(sendWaSrc.includes("if ('status' in auth)"));
	assert.ok(!sendWaSrc.includes('maxDuration'), 'send-whatsapp must not create extra 60s function bundle');
	assert.ok(sendWaSrc.includes('sendZernioMessage'));
	assert.ok(sendWaSrc.includes("collection('binnacles')"));
	assert.ok(sendWaSrc.includes('requiresWaMe: true'));

	const workflowSrc = fs.readFileSync(
		path.join(root, '.github/workflows/tramites-crons.yml'),
		'utf8'
	);
	assert.ok(workflowSrc.includes('*/15 * * * *'));
	assert.ok(workflowSrc.includes('30 14 * * *'));
	assert.ok(workflowSrc.includes('/api/tramites/health-cron'));

	const svelteCfg = fs.readFileSync(path.join(root, 'svelte.config.js'), 'utf8');
	assert.ok(svelteCfg.includes('split: false'));
});

console.log(`\nALL ${passed} ALERTS & WHATSAPP TESTS PASSED!`);
