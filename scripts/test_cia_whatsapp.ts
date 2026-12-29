import assert from 'node:assert/strict';
import {
	CIA_WHATSAPP_TEMPLATES,
	evaluateCiaDailyCap,
	formatZernioCiaError,
	getChihuahuaDateKey,
	isWhatsAppWindowOpen,
	resolveCiaWhatsAppDispatch
} from '../src/lib/server/ciaWhatsAppCore';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`PASS: ${name}`);
}

const NOW = Date.parse('2026-12-29T18:00:00Z'); // 12:00 PM Chihuahua

test('1. Las 4 plantillas cumplen reglas Meta (sin {{N}} al inicio/fin y ejemplos exactos)', () => {
	assert.equal(CIA_WHATSAPP_TEMPLATES.length, 4);
	for (const tpl of CIA_WHATSAPP_TEMPLATES) {
		assert.equal(tpl.category, 'MARKETING');
		assert.equal(tpl.language, 'es_MX');
		const body = tpl.components[0];
		assert.equal(body.type, 'body', `${tpl.name} type debe ser 'body' en minúsculas`);
		assert.ok(body && body.text.length > 20, `${tpl.name} text válido`);
		assert.ok(!/^\s*\{\{\d+\}\}/.test(body.text), `${tpl.name} no inicia con variable`);
		assert.ok(!/\{\{\d+\}\}\s*[.!?]?\s*$/.test(body.text), `${tpl.name} no termina con variable`);
		const matches = body.text.match(/\{\{\d+\}\}/g) || [];
		assert.equal(matches.length, body.example.body_text[0].length, `${tpl.name} ejemplos coinciden`);
	}
});

test('2. getChihuahuaDateKey devuelve YYYY-MM-DD en zona America/Chihuahua', () => {
	// 2026-12-30T03:00:00Z todavía es 2026-12-29 21:00 en Chihuahua
	assert.equal(getChihuahuaDateKey(Date.parse('2026-12-30T03:00:00Z')), '2026-12-29');
	assert.equal(getChihuahuaDateKey(NOW), '2026-12-29');
});

test('3. isWhatsAppWindowOpen: abierta 24h, abierta 72h CTWA y vencida', () => {
	const open24 = isWhatsAppWindowOpen({ lastInboundMs: NOW - 2 * 3600_000 }, NOW);
	assert.equal(open24.open, true);

	const open72 = isWhatsAppWindowOpen({ waWindowExpiresAtMs: NOW + 48 * 3600_000 }, NOW);
	assert.equal(open72.open, true);

	const closed = isWhatsAppWindowOpen(
		{ waWindowExpiresAtMs: NOW - 1000, lastInboundMs: NOW - 25 * 3600_000 },
		NOW
	);
	assert.equal(closed.open, false);
});

test('4. Ventana abierta usa texto libre sin plantilla', () => {
	const res = resolveCiaWhatsAppDispatch({
		contact: { id: 'c1', name: 'Carlos', lastInboundMs: NOW - 3600_000 },
		meta: { stage: 'E4', propertyIds: ['EB-SS1832'] },
		draftText: 'Hola Carlos, aquí va la casa que platicamos.',
		nowMs: NOW
	});
	assert.equal(res.deliveryType, 'free_text');
	assert.equal(res.text, 'Hola Carlos, aquí va la casa que platicamos.');
	assert.equal(res.templateName, null);
});

test('5. Fuera de 24h: E4/E1 con propiedad -> nuevo_inventario_match', () => {
	const prop = { id: 'EB-SS1832', public_id: 'EB-SS1832', price: 3250000, colonia: 'San Francisco' };
	const resE4 = resolveCiaWhatsAppDispatch({
		contact: { id: 'c2', name: 'Ana', lastInboundMs: NOW - 48 * 3600_000 },
		meta: {
			stage: 'E4',
			propertyIds: ['EB-SS1832'],
			propertyLinks: ['https://matchhome.vercel.app/propuesta/EB-SS1832?c=c2']
		},
		property: prop,
		nowMs: NOW
	});
	assert.equal(resE4.deliveryType, 'template');
	assert.equal(resE4.templateName, 'nuevo_inventario_match');
	assert.equal(resE4.components[0].parameters.length, 4);
	assert.equal(resE4.components[0].parameters[0].text, 'Ana');
	assert.equal(resE4.components[0].parameters[1].text, 'San Francisco');

	const resE1 = resolveCiaWhatsAppDispatch({
		contact: { id: 'c3', name: 'Luis' },
		meta: { stage: 'E1', propertyIds: ['EB-SS1832'] },
		property: prop,
		nowMs: NOW
	});
	assert.equal(resE1.deliveryType, 'template');
	assert.equal(resE1.templateName, 'nuevo_inventario_match');
});

test('6. Fuera de 24h: E2 seguimiento, E4 saturación y afterMissedCall -> seguimiento_busqueda_matchhome', () => {
	const e2 = resolveCiaWhatsAppDispatch({
		contact: { id: 'c4', name: 'Sofia', selecTP: 'Casa' },
		meta: { stage: 'E2', e2Step: 'followup_call' },
		nowMs: NOW
	});
	assert.equal(e2.templateName, 'seguimiento_busqueda_matchhome');

	const e4Sat = resolveCiaWhatsAppDispatch({
		contact: { id: 'c5', name: 'Marco', selecTP: 'Departamento' },
		meta: { stage: 'E4', isE4SaturationCheckIn: true, propertyIds: ['EB-SS1832'] },
		nowMs: NOW
	});
	assert.equal(e4Sat.templateName, 'seguimiento_busqueda_matchhome');

	const missed = resolveCiaWhatsAppDispatch({
		contact: { id: 'c6', name: 'Jorge', selecTP: 'Casa' },
		meta: { stage: 'E4', propertyIds: ['EB-SS1832'] },
		afterMissedCall: true,
		nowMs: NOW
	});
	assert.equal(missed.templateName, 'seguimiento_busqueda_matchhome');
});

test('7. Fuera de 24h: E3 step1 y PAU -> reactivacion_permiso_matchhome; E3 step2 -> actualizar_busqueda_matchhome', () => {
	const step1 = resolveCiaWhatsAppDispatch({
		contact: { id: 'c7', name: 'Elena', locaProperty: ['Reliz'] },
		meta: { stage: 'E3', coldStep: 'step1_check' },
		nowMs: NOW
	});
	assert.equal(step1.templateName, 'reactivacion_permiso_matchhome');

	const pau = resolveCiaWhatsAppDispatch({
		contact: { id: 'c8', name: 'Pedro' },
		meta: { stage: 'PAU', isPausedCheckIn: true },
		nowMs: NOW
	});
	assert.equal(pau.templateName, 'reactivacion_permiso_matchhome');

	const step2 = resolveCiaWhatsAppDispatch({
		contact: { id: 'c9', name: 'Laura' },
		meta: {
			stage: 'E3',
			coldStep: 'step2_send_link',
			e3FormUrl: 'https://matchhome.vercel.app/buscar?c=c9'
		},
		nowMs: NOW
	});
	assert.equal(step2.templateName, 'actualizar_busqueda_matchhome');
	assert.equal(step2.components[0].parameters[1].text, 'https://matchhome.vercel.app/buscar?c=c9');
});

test('8. evaluateCiaDailyCap permite 14/15 y bloquea 15/15', () => {
	const ok = evaluateCiaDailyCap(14, 15);
	assert.equal(ok.allowed, true);
	assert.equal(ok.remaining, 1);

	const blocked = evaluateCiaDailyCap(15, 15);
	assert.equal(blocked.allowed, false);
	assert.equal(blocked.remaining, 0);
	assert.ok(blocked.error && blocked.error.includes('15/15'));
});

test('9. formatZernioCiaError traduce errores críticos de Meta/Zernio a español', () => {
	assert.ok(formatZernioCiaError('(#131042) Business eligibility payment issue').includes('#680'));
	assert.ok(formatZernioCiaError('(#132001) Template name does not exist').includes('/herramientas'));
	assert.ok(formatZernioCiaError('(#131047) Re-engagement message 24 hour window').includes('ventana de 24h'));
});

console.log(`\nALL ${passed}/9 TESTS PASSED`);
