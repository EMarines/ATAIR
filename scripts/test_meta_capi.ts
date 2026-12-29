import assert from 'node:assert/strict';
import type { Contact } from '../src/lib/types';
import {
	CAPI_ATTRIBUTION_WINDOW_MS,
	buildZernioConversionPayload,
	evaluateMetaCapiTriggers,
	formatPhoneE164Digits
} from '../src/lib/server/metaCapiCore';
import { parseInboundWebhookPayload } from '../src/lib/server/waInboundCore';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`✅ PASS: ${name}`);
}

console.log('--- TEST SUITE: META CAPI (CTWA) ---');

const NOW = Date.parse('2026-12-29T16:00:00Z');
const AD_ENTRY_2D_AGO = NOW - 2 * 86_400_000;

const baseAdLead: Partial<Contact> = {
	name: 'Carlos Ruiz',
	telephon: '6141234567',
	isActive: true,
	typeContact: 'Comprador',
	contactStage: 'Etapa 1 · Primer Contacto',
	waConversationId: 'conv_abc123',
	waLastAdEntryMs: AD_ENTRY_2D_AGO,
	waAdAttribution: {
		sourceType: 'ad',
		sourceId: '12345',
		ctwaClid: 'ARAk_real_click_id',
		capturedAtMs: AD_ENTRY_2D_AGO
	}
};

test('Excludes test leads to avoid polluting Meta Ads algorithm', () => {
	const res = evaluateMetaCapiTriggers({
		contactId: 'test_1',
		contact: { ...baseAdLead, isTestLead: true },
		promotedToBadge: 'E4',
		nowMs: NOW
	});
	assert.equal(res.eligible, false);
	assert.equal(res.skipReason, 'test_lead_excluded');
	assert.equal(res.eventsToSend.length, 0);
});

test('Skips contacts without CTWA attribution or outside 7-day window', () => {
	const organic = evaluateMetaCapiTriggers({
		contactId: 'c_org',
		contact: { ...baseAdLead, waLastAdEntryMs: 0, waAdAttribution: undefined },
		promotedToBadge: 'E4',
		nowMs: NOW
	});
	assert.equal(organic.eligible, false);
	assert.equal(organic.skipReason, 'no_ctwa_attribution');

	const expired = evaluateMetaCapiTriggers({
		contactId: 'c_exp',
		contact: {
			...baseAdLead,
			waLastAdEntryMs: NOW - CAPI_ATTRIBUTION_WINDOW_MS - 60_000
		},
		promotedToBadge: 'E4',
		nowMs: NOW
	});
	assert.equal(expired.eligible, false);
	assert.equal(expired.skipReason, 'attribution_window_expired_7d');
});

test('Fires LeadSubmitted on E1 -> E2 and deduplicates on repeated turn', () => {
	const first = evaluateMetaCapiTriggers({
		contactId: 'c1',
		contact: baseAdLead,
		promotedToBadge: 'E2',
		changedFields: ['budget', 'locaProperty'],
		nowMs: NOW
	});
	assert.equal(first.eligible, true);
	assert.deepEqual(
		first.eventsToSend.map((e) => e.eventName),
		['LeadSubmitted']
	);

	const second = evaluateMetaCapiTriggers({
		contactId: 'c1',
		contact: {
			...baseAdLead,
			metaCapi: {
				lastAdEntryMs: AD_ENTRY_2D_AGO,
				leadSubmittedAtMs: NOW
			}
		},
		promotedToBadge: 'E2',
		changedFields: ['numBeds', 'numBaths'],
		nowMs: NOW + 60_000
	});
	assert.equal(second.eventsToSend.length, 0);
});

test('Direct E1 -> E4 jump or cita fires LeadSubmitted AND QualifiedLead (never Schedule)', () => {
	const res = evaluateMetaCapiTriggers({
		contactId: 'c2',
		contact: baseAdLead,
		promotedToBadge: 'E4',
		handoffReason: 'cita',
		nowMs: NOW
	});
	assert.deepEqual(
		res.eventsToSend.map((e) => e.eventName),
		['LeadSubmitted', 'QualifiedLead']
	);
	assert.equal(
		res.eventsToSend.some((e) => (e.eventName as string) === 'Schedule'),
		false
	);
});

test('Fresh ad click resets deduplication for new 7-day cycle', () => {
	const newerAdMs = NOW - 3600_000;
	const res = evaluateMetaCapiTriggers({
		contactId: 'c3',
		contact: {
			...baseAdLead,
			waLastAdEntryMs: newerAdMs,
			metaCapi: {
				lastAdEntryMs: AD_ENTRY_2D_AGO,
				leadSubmittedAtMs: AD_ENTRY_2D_AGO + 1000,
				qualifiedLeadAtMs: AD_ENTRY_2D_AGO + 2000
			}
		},
		promotedToBadge: 'E4',
		nowMs: NOW
	});
	assert.deepEqual(
		res.eventsToSend.map((e) => e.eventName),
		['LeadSubmitted', 'QualifiedLead']
	);
	assert.match(res.eventsToSend[0].eventId, new RegExp(`_${newerAdMs}_LeadSubmitted$`));
});

test('formatPhoneE164Digits normalizes MX phone formats cleanly', () => {
	assert.equal(formatPhoneE164Digits('6141015179'), '526141015179');
	assert.equal(formatPhoneE164Digits('+52 1 614 101 5179'), '526141015179');
	assert.equal(formatPhoneE164Digits('526141015179'), '526141015179');
});

test('buildZernioConversionPayload creates exact Zernio contract', () => {
	const payload = buildZernioConversionPayload({
		accountId: 'acc_123',
		eventName: 'QualifiedLead',
		eventId: 'capi_c2_1_QualifiedLead',
		conversationId: 'conv_abc123',
		phone: '+52 1 614 101 5179',
		pageId: '999888'
	});
	assert.deepEqual(payload, {
		accountId: 'acc_123',
		eventName: 'QualifiedLead',
		eventId: 'capi_c2_1_QualifiedLead',
		conversationId: 'conv_abc123',
		phoneE164: '526141015179',
		pageId: '999888'
	});
});

test('parseInboundWebhookPayload captures ctwa_clid from both message.metadata.referral and conversation.metadata', () => {
	const fromMsg = parseInboundWebhookPayload({
		event: 'message.received',
		message: {
			id: 'm1',
			direction: 'incoming',
			text: 'Hola quiero info',
			sender: { phoneNumber: '5216141234567', name: 'Lead Ad' },
			metadata: {
				referral: {
					ctwa_clid: 'CLID_MSG_1',
					source_type: 'ad',
					source_id: 'ad_99',
					headline: 'Casa Barrancas'
				}
			}
		},
		conversation: { id: 'conv_1' }
	});
	assert.equal(fromMsg[0].referral?.ctwaClid, 'CLID_MSG_1');
	assert.equal(fromMsg[0].referral?.sourceId, 'ad_99');
	assert.equal(fromMsg[0].referral?.headline, 'Casa Barrancas');

	const fromConv = parseInboundWebhookPayload({
		event: 'message.received',
		message: {
			id: 'm2',
			direction: 'incoming',
			text: 'Sigo interesado',
			sender: { phoneNumber: '5216141234567', name: 'Lead Ad' }
		},
		conversation: {
			id: 'conv_1',
			metadata: {
				ctwa_clid: 'CLID_CONV_2',
				ctwa_source_id: 'ad_100',
				ctwa_headline: 'Casa San Felipe'
			}
		}
	});
	assert.equal(fromConv[0].referral?.ctwaClid, 'CLID_CONV_2');
	assert.equal(fromConv[0].referral?.sourceId, 'ad_100');
	assert.equal(fromConv[0].referral?.headline, 'Casa San Felipe');
});

console.log(`\nALL ${passed} META CAPI TESTS PASSED`);
