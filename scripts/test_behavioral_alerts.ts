import assert from 'node:assert/strict';
import type { Contact } from '../src/lib/types';
import {
	BEHAVIORAL_ALERT_COOLDOWN_MS,
	DORMANT_THRESHOLD_MS,
	REOPEN_MIN_GAP_MS,
	buildBehavioralAntiCreepyDraft,
	buildBehavioralPushoverPayload,
	buildBehavioralUrgentTodo,
	evaluateBehavioralProposalView
} from '../src/lib/server/behavioralAlertsCore';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`✅ PASS: ${name}`);
}

console.log('--- TEST SUITE: BEHAVIORAL ALERTS ---');

const DAY_TIME_MS = Date.parse('2026-12-28T18:00:00Z'); // 12:00 Chihuahua
const NIGHT_TIME_MS = Date.parse('2026-12-29T04:00:00Z'); // 22:00 Chihuahua

const freshBuyer: Partial<Contact> = {
	name: 'Laura Méndez',
	telephon: '6145559999',
	isActive: true,
	typeContact: 'Comprador',
	contactStage: 'Etapa 4 · Búsqueda Activa',
	budget: 3_200_000,
	lastResponse: DAY_TIME_MS - 3600_000,
	createdAt: DAY_TIME_MS - 10 * 86_400_000
};

test('First view of a fresh lead records view without alerting', () => {
	const res = evaluateBehavioralProposalView({
		contact: freshBuyer,
		propertyId: 'EB-WU2999',
		nowMs: DAY_TIME_MS
	});
	assert.equal(res.eligible, true);
	assert.equal(res.isDuplicateReload, false);
	assert.equal(res.viewCount, 1);
	assert.equal(res.shouldAlert, false);
	assert.deepEqual(res.reasons, []);
});

test('Rapid reload (<2 min) is deduplicated without incrementing or alerting', () => {
	const first = evaluateBehavioralProposalView({
		contact: freshBuyer,
		propertyId: 'EB-WU2999',
		nowMs: DAY_TIME_MS
	});
	const reload = evaluateBehavioralProposalView({
		contact: { ...freshBuyer, behavioralAlerts: first.nextBehavioralState },
		propertyId: 'EB-WU2999',
		nowMs: DAY_TIME_MS + REOPEN_MIN_GAP_MS - 1_000
	});
	assert.equal(reload.isDuplicateReload, true);
	assert.equal(reload.viewCount, 1);
	assert.equal(reload.shouldAlert, false);
});

test('Reopen (>=2 views >2 min apart) triggers Pushover priority 0 during daytime', () => {
	const first = evaluateBehavioralProposalView({
		contact: freshBuyer,
		propertyId: 'EB-WU2999',
		nowMs: DAY_TIME_MS
	});
	const second = evaluateBehavioralProposalView({
		contact: { ...freshBuyer, behavioralAlerts: first.nextBehavioralState },
		propertyId: 'eb-wu2999',
		nowMs: DAY_TIME_MS + REOPEN_MIN_GAP_MS + 5_000
	});
	assert.equal(second.shouldAlert, true);
	assert.equal(second.alertReasonKey, 'reopen');
	assert.equal(second.viewCount, 2);
	assert.equal(second.pushoverPriority, 0);
});

test('Dormant lead (>=3 days inactive) triggers alert even on 1st view', () => {
	const dormant: Partial<Contact> = {
		...freshBuyer,
		lastResponse: DAY_TIME_MS - DORMANT_THRESHOLD_MS - 86_400_000
	};
	const res = evaluateBehavioralProposalView({
		contact: dormant,
		propertyId: 'MH-100',
		nowMs: DAY_TIME_MS
	});
	assert.equal(res.shouldAlert, true);
	assert.equal(res.alertReasonKey, 'dormant_revival');
	assert.equal(res.daysDormant, 4);
});

test('6-hour cooldown blocks repeat alerts for same contact', () => {
	const dormant: Partial<Contact> = {
		...freshBuyer,
		lastResponse: DAY_TIME_MS - 5 * 86_400_000
	};
	const first = evaluateBehavioralProposalView({
		contact: dormant,
		propertyId: 'MH-100',
		nowMs: DAY_TIME_MS
	});
	assert.equal(first.shouldAlert, true);

	const insideCooldown = evaluateBehavioralProposalView({
		contact: { ...dormant, behavioralAlerts: first.nextBehavioralState },
		propertyId: 'MH-100',
		nowMs: DAY_TIME_MS + BEHAVIORAL_ALERT_COOLDOWN_MS - 60_000
	});
	assert.equal(insideCooldown.cooldownActive, true);
	assert.equal(insideCooldown.shouldAlert, false);

	const afterCooldown = evaluateBehavioralProposalView({
		contact: { ...dormant, behavioralAlerts: first.nextBehavioralState },
		propertyId: 'MH-100',
		nowMs: DAY_TIME_MS + BEHAVIORAL_ALERT_COOLDOWN_MS + 1_000
	});
	assert.equal(afterCooldown.cooldownActive, false);
	assert.equal(afterCooldown.shouldAlert, true);
});

test('Ineligible roles (E5, OW, S1 agent) are skipped', () => {
	for (const c of [
		{ ...freshBuyer, contactStage: 'Etapa 5 · Cierre' },
		{ ...freshBuyer, typeContact: 'Vendedor', contactStage: 'OW' },
		{ ...freshBuyer, typeContact: 'Agente Inmobiliario', procedencia: 'S1' }
	]) {
		const res = evaluateBehavioralProposalView({
			contact: c,
			propertyId: 'MH-100',
			nowMs: DAY_TIME_MS
		});
		assert.equal(res.eligible, false);
		assert.equal(res.shouldAlert, false);
	}
});

test('Quiet hours (21:00–07:59 Chihuahua) downgrade Pushover priority to -1', () => {
	const dormant: Partial<Contact> = {
		...freshBuyer,
		lastResponse: NIGHT_TIME_MS - 6 * 86_400_000
	};
	const res = evaluateBehavioralProposalView({
		contact: dormant,
		propertyId: 'EB-SS1832',
		nowMs: NIGHT_TIME_MS
	});
	assert.equal(res.shouldAlert, true);
	assert.equal(res.isQuietHours, true);
	assert.equal(res.pushoverPriority, -1);
});

test('Urgent todo uses deterministic ID and anti-creepy WhatsApp draft', () => {
	const dormant: Partial<Contact> = {
		...freshBuyer,
		lastResponse: DAY_TIME_MS - 4 * 86_400_000
	};
	const evalRes = evaluateBehavioralProposalView({
		contact: dormant,
		propertyId: 'EB-WU2999',
		nowMs: DAY_TIME_MS
	});
	const { taskId, todo } = buildBehavioralUrgentTodo({
		contactId: 'c_laura',
		contact: dormant,
		property: { colonia: 'Col. Revolución', public_id: 'EB-WU2999' },
		propertyId: 'EB-WU2999',
		evalResult: evalRes,
		nowMs: DAY_TIME_MS
	});
	assert.equal(taskId, 'hot_view_c_laura_2026-12-28');
	assert.equal(todo.timeTask, 'AHORA');
	assert.equal((todo.copilotoMeta as any)?.priority, 100);
	const draft = buildBehavioralAntiCreepyDraft({
		contactName: 'Laura Méndez',
		propertyZone: 'Col. Revolución'
	});
	assert.doesNotMatch(draft, /vi que abriste|abriste el link|detecté/i);
	const pushover = buildBehavioralPushoverPayload({
		contactId: 'c_laura',
		contact: dormant,
		property: { colonia: 'Col. Revolución', public_id: 'EB-WU2999' },
		propertyId: 'EB-WU2999',
		evalResult: evalRes
	});
	assert.match(pushover.title, /Lead dormido/i);
	assert.equal(pushover.url, 'https://atair.vercel.app/contact/c_laura');
});

console.log(`\nALL ${passed} BEHAVIORAL ALERT TESTS PASSED`);
