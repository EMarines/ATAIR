import assert from 'node:assert/strict';
import type { Contact, Property } from '../src/lib/types';
import {
	buildPropertyGroundingContext,
	detectHumanHandoffTrigger,
	evaluateEvaContactEligibility,
	resolvePushoverPriorityForChihuahua
} from '../src/lib/server/evaRespondCore';
import {
	buildEvaV2FallbackReply,
	buildEvaV2HandoffSummary,
	extractFallbackProfileFromText,
	formatConversationHistoryForPrompt,
	getIsoWeekKey,
	mergeExtractedProfileIntoContact,
	normalizeAudioMimeType,
	rankAndSelectEvaInventory,
	resolveHandoffFromAnalysis,
	validateEvaReplySafety
} from '../src/lib/server/evaV2Core';
import {
	buildAutoInboundFollowUpTodo,
	getNextBusinessDayChihuahua10AmMs
} from '../src/lib/server/waInboundCore';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`✅ PASS: ${name}`);
}

console.log('--- TEST SUITE: EVA V2 TOP 1% ---');

// 1. Compuerta de elegibilidad
test('Eligibility allows active E1–E4, A1, A2', () => {
	for (const stage of [
		'Etapa 1 · Primer Contacto',
		'Etapa 2 · Perfilamiento',
		'Etapa 3 · Filtro / Reactivación',
		'Etapa 4 · Búsqueda Activa'
	]) {
		const res = evaluateEvaContactEligibility({
			isActive: true,
			typeContact: 'Comprador',
			contactStage: stage
		});
		assert.equal(res.eligible, true, `Expected eligible for ${stage}`);
	}
	assert.equal(
		evaluateEvaContactEligibility({ isActive: true, typeContact: 'Arrendatario', contactStage: 'A1' })
			.eligible,
		true
	);
	assert.equal(
		evaluateEvaContactEligibility({ isActive: true, typeContact: 'Arrendatario', contactStage: 'A2' })
			.eligible,
		true
	);
});

test('Eligibility blocks E5, E6, OW, S1 agent, NA, INV, PAU, IN', () => {
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: true,
			typeContact: 'Comprador',
			contactStage: 'Etapa 5 · Cierre'
		}).eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: true,
			typeContact: 'Comprador',
			contactStage: 'Etapa 6 · Post-Venta'
		}).eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({ isActive: true, typeContact: 'Vendedor', contactStage: 'OW' })
			.eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: true,
			typeContact: 'Agente Inmobiliario',
			procedencia: 'S1'
		}).eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({ isActive: true, typeContact: 'Otro', contactStage: 'NA' })
			.eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: true,
			typeContact: 'Inversionista',
			contactStage: 'INV'
		}).eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: false,
			inactiveReason: 'pausado',
			contactStage: 'Etapa 2 · Perfilamiento'
		}).eligible,
		false
	);
	assert.equal(
		evaluateEvaContactEligibility({
			isActive: false,
			inactiveReason: 'no_interesa',
			contactStage: 'Etapa 3 · Filtro / Reactivación'
		}).eligible,
		false
	);
});

// 2. Inventario vivo estrictamente MH -> EB -> S1 y holdback S2/S3
const baseCatalog: Property[] = [
	{
		id: 'p_s3',
		public_id: 'S3-900',
		title: 'Casa S3 en Norte',
		price: 3_100_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'synergy',
		synergyLevel: 'S3',
		locaProperty: ['Norte'],
		bedrooms: 3
	} as any,
	{
		id: 'p_s2',
		public_id: 'S2-800',
		title: 'Casa S2 en Norte',
		price: 3_150_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'synergy',
		synergyLevel: 'S2',
		locaProperty: ['Norte'],
		bedrooms: 3
	} as any,
	{
		id: 'p_s1',
		public_id: 'S1-700',
		title: 'Casa S1 en Norte',
		price: 3_200_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'synergy',
		synergyLevel: 'S1',
		locaProperty: ['Norte'],
		bedrooms: 3
	} as any,
	{
		id: 'p_eb',
		public_id: 'EB-500',
		title: 'Casa EB en Norte',
		price: 3_250_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'easybroker',
		locaProperty: ['Norte'],
		bedrooms: 3
	} as any,
	{
		id: 'p_mh',
		public_id: 'MH-100',
		title: 'Casa MH en Norte',
		price: 3_300_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'direct',
		isOwn: true,
		locaProperty: ['Norte'],
		bedrooms: 3
	} as any,
	{
		id: 'p_cash_only',
		public_id: 'MH-CASH',
		title: 'Casa Solo Contado en Norte',
		price: 3_200_000,
		property_type: 'Casa',
		selecTO: 'sale',
		property_status: 'available',
		source: 'direct',
		isOwn: true,
		locaProperty: ['Norte'],
		bedrooms: 3,
		acceptedPaymentModes: ['contado']
	} as any
];

test('Inventory prioritizes MH -> EB -> S1, excludes already-sent & cash-incompatible, never returns S2/S3', () => {
	const contact: Partial<Contact> = {
		selecTO: 'Venta',
		selecTP: 'Casa',
		budget: 3_250_000,
		locaProperty: ['Norte'],
		numBeds: 3,
		modePay: 'Crédito Hipotecario',
		sendedProperties: ['EB-500']
	};
	const res = rankAndSelectEvaInventory({
		contact,
		catalog: baseCatalog,
		maxResults: 2
	});
	assert.deepEqual(res.recommendedPublicIds, ['MH-100', 'S1-700']);
	assert.equal(res.hiddenSynergyIds.length, 0);
});

test('Inventory captures hiddenSynergyIds when ONLY S2/S3 match', () => {
	const onlyS2S3 = baseCatalog.filter((p) => p.public_id === 'S2-800' || p.public_id === 'S3-900');
	const contact: Partial<Contact> = {
		selecTO: 'Venta',
		selecTP: 'Casa',
		budget: 3_100_000,
		locaProperty: ['Norte'],
		numBeds: 3,
		modePay: 'Contado'
	};
	const res = rankAndSelectEvaInventory({
		contact,
		catalog: onlyS2S3,
		maxResults: 2
	});
	assert.equal(res.recommended.length, 0);
	assert.deepEqual(res.hiddenSynergyIds, ['S2-800', 'S3-900']);
});

// 3. Fusión de perfil México y promoción monotónica
test('Profile merge promotes E1 -> E2, then E2 -> E4, never touches notes/comContact, captures OW', () => {
	const initial: Partial<Contact> = {
		contactStage: 'Etapa 1 · Primer Contacto',
		typeContact: 'Comprador',
		isActive: true,
		notes: 'NOTA MANUAL INTOCABLE',
		comContact: 'COMENTARIO FIJO INTOCABLE'
	};
	const step1 = mergeExtractedProfileIntoContact(
		initial,
		{ operation: 'sale', propertyType: 'Casa', zones: ['centronorte'] },
		'provide_criteria',
		1000
	);
	assert.equal(step1.promotedToBadge, 'E2');
	assert.equal(step1.contactPatch.contactStage, 'Etapa 2 · Perfilamiento');
	assert.equal('notes' in step1.contactPatch, false);
	assert.equal('comContact' in step1.contactPatch, false);

	const step2 = mergeExtractedProfileIntoContact(
		step1.mergedContact,
		{
			budget: 3_800_000,
			paymentMode: 'credito hipotecario',
			preApproved: true,
			urgency: '1_3_meses',
			hasPropertyToSell: true
		},
		'provide_criteria',
		2000
	);
	assert.equal(step2.promotedToBadge, 'E4');
	assert.equal(step2.contactPatch.contactStage, 'Etapa 4 · Búsqueda Activa');
	assert.equal(step2.mergedContact.evaProfile?.preApproved, true);
	assert.equal(step2.mergedContact.evaProfile?.hasPropertyToSell, true);
	assert.equal(step2.mergedContact.notes, 'NOTA MANUAL INTOCABLE');

	// Never downgrade E4
	const step3 = mergeExtractedProfileIntoContact(
		step2.mergedContact,
		{ bedrooms: 3 },
		'provide_criteria',
		3000
	);
	assert.equal(step3.promotedToStage, undefined);
	assert.equal(step3.mergedContact.contactStage, 'Etapa 4 · Búsqueda Activa');
});

test('Profile merge promotes A1 -> A2 when tenant gives type + budget + zone', () => {
	const tenant: Partial<Contact> = {
		contactStage: 'A1',
		typeContact: 'Arrendatario',
		isActive: true
	};
	const merged = mergeExtractedProfileIntoContact(
		tenant,
		{ operation: 'rental', propertyType: 'Departamento', budget: 18_000, zones: ['norte'] },
		'provide_criteria',
		5000
	);
	assert.equal(merged.promotedToBadge, 'A2');
	assert.equal(merged.contactPatch.contactStage, 'A2');
});

// 4. Horario de silencio Pushover Chihuahua (UTC-6 estándar en diciembre)
test('Chihuahua quiet hours downgrade P2 during 21:00–07:59 and keep P2 during 08:00–20:59', () => {
	// 2026-12-28 07:59 America/Chihuahua (UTC-6) = 13:59 UTC
	const h0759 = resolvePushoverPriorityForChihuahua(2, Date.parse('2026-12-28T13:59:00Z'));
	assert.equal(h0759.chihuahuaHour, 7);
	assert.equal(h0759.priority, 0);
	assert.equal(h0759.quietHoursDowngraded, true);

	// 2026-12-28 08:00 America/Chihuahua = 14:00 UTC
	const h0800 = resolvePushoverPriorityForChihuahua(2, Date.parse('2026-12-28T14:00:00Z'));
	assert.equal(h0800.chihuahuaHour, 8);
	assert.equal(h0800.priority, 2);
	assert.equal(h0800.quietHoursDowngraded, false);

	// 2026-12-28 20:59 America/Chihuahua = 2026-12-29T02:59:00Z
	const h2059 = resolvePushoverPriorityForChihuahua(2, Date.parse('2026-12-29T02:59:00Z'));
	assert.equal(h2059.chihuahuaHour, 20);
	assert.equal(h2059.priority, 2);
	assert.equal(h2059.quietHoursDowngraded, false);

	// 2026-12-28 21:00 America/Chihuahua = 2026-12-29T03:00:00Z
	const h2100 = resolvePushoverPriorityForChihuahua(2, Date.parse('2026-12-29T03:00:00Z'));
	assert.equal(h2100.chihuahuaHour, 21);
	assert.equal(h2100.priority, 0);
	assert.equal(h2100.quietHoursDowngraded, true);
});

// 5. Negación de cita + handoff fallback
test('Cita negation guard prevents false positive P2 emergency', () => {
	assert.equal(detectHumanHandoffTrigger('Todavía no quiero cita, solo fotos porfa', 0).triggered, false);
	assert.equal(detectHumanHandoffTrigger('Por ahora no quiero agendar visita', 0).triggered, false);
	const realCita = detectHumanHandoffTrigger('¿La podemos ver mañana a las 5?', 0);
	assert.equal(realCita.triggered, true);
	assert.equal(realCita.reason, 'cita');
	assert.equal(realCita.pushoverPriority, 2);
});

test('Quiet-hours cita fallback reply promises morning confirmation', () => {
	const handoff = resolveHandoffFromAnalysis({
		analysis: {
			intent: 'appointment_request',
			needsInventorySearch: false,
			appointmentConfidence: 'explicit',
			extractedProfile: {}
		},
		combinedText: 'Quiero agendar visita mañana',
		currentTurnCount: 1,
		nowMs: Date.parse('2026-12-29T04:00:00Z') // 22:00 Chihuahua
	});
	assert.equal(handoff.pushoverPriority, 0);
	assert.equal(handoff.isQuietHours, true);

	const fallback = buildEvaV2FallbackReply({
		contactName: 'Luis Pérez',
		contactId: 'c1',
		grounding: buildPropertyGroundingContext({ property: null, contact: {}, contactId: 'c1' }),
		recommendedProperties: [],
		handoff
	});
	assert.match(fallback, /mañana a primera hora/i);
});

// 6. Audio MIME, history formatting, reply safety, grounding & summary
test('Audio MIME normalization handles WhatsApp ogg/opus codecs', () => {
	assert.equal(normalizeAudioMimeType('audio/ogg; codecs=opus'), 'audio/ogg');
	assert.equal(normalizeAudioMimeType('audio/x-m4a'), 'audio/mp4');
	assert.equal(normalizeAudioMimeType('image/jpeg'), null);
});

test('History formatter orders ascending and includes voice transcripts', () => {
	const text = formatConversationHistoryForPrompt([
		{ direction: 'outbound', actorType: 'agent', text: '¿Qué zona buscas?', timestampMs: 200 },
		{
			direction: 'inbound',
			transcript: 'Busco en Canteras hasta 4 millones',
			timestampMs: 300
		},
		{ direction: 'inbound', text: 'Hola', timestampMs: 100 }
	]);
	assert.equal(
		text,
		'[Lead] Hola\n[Eva] ¿Qué zona buscas?\n[Lead] [Nota de voz]: Busco en Canteras hasta 4 millones'
	);
});

test('Reply safety rejects hallucinated URLs and accepts allowed URLs', () => {
	const allowed = ['https://matchhome.vercel.app/propuesta/MH-100?c=c1'];
	assert.equal(
		validateEvaReplySafety({
			reply: 'Aquí está la ficha: https://matchhome.vercel.app/propuesta/MH-100?c=c1. ¿Qué opinas?',
			allowedUrls: allowed
		}).valid,
		true
	);
	const bad = validateEvaReplySafety({
		reply: 'Mira esta otra: https://evil.example.com/fake',
		allowedUrls: allowed
	});
	assert.equal(bad.valid, false);
	assert.equal(bad.reason, 'unauthorized_url');
});

test('Property grounding uses normalized parking_spaces/lot_size/construction_size and hides exact address', () => {
	const prop: Partial<Property> = {
		public_id: 'MH-100',
		title: 'Casa Demo',
		price: 3_500_000,
		property_status: 'available',
		location: 'Calle Secreta #123, San Felipe',
		colonia: 'San Felipe',
		locaProperty: ['Centronorte'],
		show_exact_location: false,
		bedrooms: 3,
		bathrooms: 2.5,
		parking_spaces: 2,
		lot_size: 200,
		construction_size: 185
	};
	const bundle = buildPropertyGroundingContext({ property: prop, contact: {}, contactId: 'c1' });
	assert.equal(bundle.factsText.includes('Estacionamientos: 2'), true);
	assert.equal(bundle.factsText.includes('Terreno: 200 m²'), true);
	assert.equal(bundle.factsText.includes('Construcción: 185 m²'), true);
	assert.equal(bundle.factsText.includes('Calle Secreta #123'), false);
});

test('Summary & ISO week key format cleanly', () => {
	const summary = buildEvaV2HandoffSummary({
		contactName: 'Ana Gómez',
		phone: '6141234567',
		contactId: 'c99',
		reason: 'Cita',
		combinedText: 'La quiero ver mañana',
		previousBadge: 'E2',
		promotedToBadge: 'E4',
		mergedContact: {
			budget: 3_800_000,
			modePay: 'Crédito Hipotecario',
			locaProperty: ['Norte'],
			evaProfile: { preApproved: true, hasPropertyToSell: true, urgency: 'inmediata' }
		},
		recommendedPublicIds: ['MH-100'],
		hiddenSynergyIds: ['S2-800']
	});
	assert.match(summary, /E2 → E4/);
	assert.match(summary, /También vende propiedad \(OW\)/);
	assert.match(summary, /S2-800/);
	assert.match(getIsoWeekKey(Date.parse('2026-12-28T18:00:00Z')), /^\d{4}-W\d{2}$/);
});

test('Fallback extractor parses MX budget, zone, bedrooms, op, type and payment mode', () => {
	const extracted = extractFallbackProfileFromText(
		'Hola, busco casa en venta en zona norte de 3 recámaras, presupuesto alrededor de 3 millones, pago con crédito hipotecario preaprobado.'
	);
	assert.equal(extracted.operation, 'sale');
	assert.equal(extracted.propertyType, 'Casa');
	assert.deepEqual(extracted.zones, ['norte']);
	assert.equal(extracted.bedrooms, 3);
	assert.equal(extracted.budget, 3_000_000);
	assert.equal(extracted.paymentMode, 'Crédito Hipotecario');
	assert.equal(extracted.preApproved, true);

	const halfMillion = extractFallbackProfileFromText('Busco depa en renta 18 mil en centronorte');
	assert.equal(halfMillion.operation, 'rental');
	assert.equal(halfMillion.propertyType, 'Departamento');
	assert.equal(halfMillion.budget, 18_000);
	assert.deepEqual(halfMillion.zones, ['centronorte']);
});

test('Inventory scopes to preferredZones first and strictly enforces $3M budget', () => {
	const mixedCatalog: Property[] = [
		{
			id: 'expensive_centronorte',
			public_id: 'EB-WC7746',
			title: 'Casa Asturias',
			price: 6_490_000,
			property_type: 'Casa',
			selecTO: 'sale',
			property_status: 'available',
			source: 'easybroker',
			locaProperty: ['Centronorte'],
			bedrooms: 3
		} as any,
		{
			id: 'fit_norte',
			public_id: 'MH-300',
			title: 'Casa Norte 3M',
			price: 3_100_000,
			property_type: 'Casa',
			selecTO: 'sale',
			property_status: 'available',
			source: 'direct',
			isOwn: true,
			locaProperty: ['Norte'],
			bedrooms: 3
		} as any,
		{
			id: 'fit_centrosur',
			public_id: 'EB-300CS',
			title: 'Casa Centrosur 3M',
			price: 2_950_000,
			property_type: 'Casa',
			selecTO: 'sale',
			property_status: 'available',
			source: 'easybroker',
			locaProperty: ['Centrosur'],
			bedrooms: 3
		} as any
	];
	const contact: Partial<Contact> = {
		selecTO: 'Venta',
		selecTP: 'Casa',
		budget: 3_000_000,
		locaProperty: ['Centrosur', 'Centronorte', 'Norte'],
		numBeds: 3,
		modePay: 'Crédito Hipotecario'
	};
	const res = rankAndSelectEvaInventory({
		contact,
		catalog: mixedCatalog,
		preferredZones: ['norte'],
		maxResults: 2
	});
	assert.deepEqual(res.recommendedPublicIds, ['MH-300']);
	assert.equal(res.recommendedPublicIds.includes('EB-WC7746'), false);
});

test('Next business day Chihuahua 10 AM avoids UTC date shift across weekends', () => {
	// Lunes 2026-12-28 18:00 Chihuahua = 2026-12-29T00:00:00Z -> Martes 2026-12-29 10:00 Chihuahua (16:00Z)
	const monEve = getNextBusinessDayChihuahua10AmMs(Date.parse('2026-12-29T00:00:00Z'));
	assert.equal(monEve.runDate, '2026-12-29');
	assert.equal(monEve.endTaskMs, Date.parse('2026-12-29T16:00:00Z'));

	// Viernes 2026-12-25 15:00 Chihuahua = 2026-12-25T21:00:00Z -> Lunes 2026-12-28 10:00 Chihuahua (16:00Z)
	const fri = getNextBusinessDayChihuahua10AmMs(Date.parse('2026-12-25T21:00:00Z'));
	assert.equal(fri.runDate, '2026-12-28');
	assert.equal(fri.endTaskMs, Date.parse('2026-12-28T16:00:00Z'));

	// Domingo 2026-12-27 20:00 Chihuahua = 2026-12-28T02:00:00Z (ya es lunes en UTC!) -> Lunes 2026-12-28 10:00 Chihuahua
	const sunEve = getNextBusinessDayChihuahua10AmMs(Date.parse('2026-12-28T02:00:00Z'));
	assert.equal(sunEve.runDate, '2026-12-28');
	assert.equal(sunEve.endTaskMs, Date.parse('2026-12-28T16:00:00Z'));
});

test('Auto inbound follow-up todo uses deterministic ID and Copiloto E1 schema', () => {
	const createdMs = Date.parse('2026-12-29T00:00:00Z'); // Lun 18:00 Chihuahua
	const { taskId, todo } = buildAutoInboundFollowUpTodo({
		contactId: 'lead_wa_123',
		contact: {
			name: 'Juan Pérez',
			lastname: '',
			telephon: '6145551234',
			contactStage: 'Etapa 1 · Primer Contacto',
			typeContact: 'Comprador',
			createdAt: createdMs,
			isActive: true,
			locaProperty: [],
			tagsProperty: [],
			plazaId: 'chihuahua',
			associatedId: null as any
		} as any,
		propHint: 'EB-WC7893',
		createdAtMs: createdMs
	});
	assert.equal(taskId, 'auto_wa_e1_lead_wa_123');
	assert.equal(todo.id, 'auto_wa_e1_lead_wa_123');
	assert.equal(todo.source, 'atair_copiloto');
	assert.equal(todo.timeTask, '10:00');
	assert.equal(todo.plazaId, 'chihuahua');
	assert.equal((todo.copilotoMeta as any)?.stage, 'E1');
	assert.equal((todo.copilotoMeta as any)?.runDate, '2026-12-29');
	assert.equal(todo.endTask, Date.parse('2026-12-29T16:00:00Z'));
});

console.log(`\nALL ${passed} EVA V2 TESTS PASSED`);
