import assert from 'node:assert/strict';
import {
	buildWaPropertyDocId,
	bundleGroupMessages,
	extractNonSocialUrls,
	isNoiseMessage,
	isSemanticDuplicate,
	isSocialOnlyPost,
	normalizePhone10,
	stripAgencyBrands,
	type RawWaGroupMessage
} from '../src/lib/functions/waGroupBundler.js';

console.log('--- TEST SUITE: WA GROUP BUNDLER & DEDUP ---');

// 1. normalizePhone10
assert.equal(normalizePhone10('5216143693910@s.whatsapp.net'), '6143693910');
assert.equal(normalizePhone10('+52 (614) 196-1637'), '6141961637');

// 2. isNoiseMessage
assert.equal(
	isNoiseMessage({
		id: '1',
		groupJid: '123@g.us',
		senderPhone: '5216141112233@s.whatsapp.net',
		isFromMe: true,
		timestampMs: 1000,
		text: 'Casa en venta 3M'
	}),
	true
);
assert.equal(
	isNoiseMessage({
		id: '2',
		groupJid: '123@g.us',
		senderPhone: '5216141112233@s.whatsapp.net',
		timestampMs: 1000,
		isSticker: true,
		mimeType: 'image/webp'
	}),
	true
);
assert.equal(
	isNoiseMessage({
		id: '3',
		groupJid: '123@g.us',
		senderPhone: '5216141112233@s.whatsapp.net',
		timestampMs: 1000,
		text: 'Sii'
	}),
	true
);
assert.equal(
	isNoiseMessage({
		id: '4',
		groupJid: '123@g.us',
		senderPhone: '5216141112233@s.whatsapp.net',
		timestampMs: 1000,
		text: 'Ya se rentó'
	}),
	true
);
assert.equal(
	isNoiseMessage({
		id: '5',
		groupJid: '123@g.us',
		senderPhone: '5216141112233@s.whatsapp.net',
		timestampMs: 1000,
		mediaType: 'image',
		mediaPath: 'statics/media/flyer.jpg'
	}),
	false
);

// 3. bundleGroupMessages (2-min burst bundling + separate senders/times)
const baseTs = 1796900000000;
const sampleMsgs: RawWaGroupMessage[] = [
	{
		id: 'm1',
		groupJid: '5216141915917-1521827637@g.us',
		groupName: 'Bolsa Inmobiliaria CUU',
		senderPhone: '5216144270102@s.whatsapp.net',
		senderName: 'Blanca Villalobos',
		timestampMs: baseTs,
		text: 'Casa en Venta Col. Cantera $4,200,000 3 recámaras',
		mediaType: 'image',
		mediaPath: 'statics/media/img1.jfif',
		fileSha256: 'sha_img_1'
	},
	{
		id: 'm2',
		groupJid: '5216141915917-1521827637@g.us',
		groupName: 'Bolsa Inmobiliaria CUU',
		senderPhone: '5216144270102@s.whatsapp.net',
		senderName: 'Blanca Villalobos',
		timestampMs: baseTs + 7000,
		mediaType: 'image',
		mediaPath: 'statics/media/img2.jfif',
		fileSha256: 'sha_img_2'
	},
	{
		id: 'm3-sticker',
		groupJid: '5216141915917-1521827637@g.us',
		senderPhone: '5216144270102@s.whatsapp.net',
		timestampMs: baseTs + 9000,
		isSticker: true,
		mimeType: 'image/webp'
	},
	{
		id: 'm4-later',
		groupJid: '5216141915917-1521827637@g.us',
		groupName: 'Bolsa Inmobiliaria CUU',
		senderPhone: '5216144270102@s.whatsapp.net',
		senderName: 'Blanca Villalobos',
		timestampMs: baseTs + 300_000, // 5 min later -> new bundle
		text: 'Terreno en Venta Reliz 300 m2 $1,800,000'
	}
];

const bundles = bundleGroupMessages(sampleMsgs, 120_000);
assert.equal(bundles.length, 2, 'Should produce 2 bundles');
assert.equal(bundles[0].imageRefs.length, 2, 'First bundle should merge 2 images');
assert.deepEqual(bundles[0].mediaSha256s, ['sha_img_1', 'sha_img_2']);
assert.equal(bundles[0].senderPhone, '6144270102');
assert.equal(bundles[1].rawText, 'Terreno en Venta Reliz 300 m2 $1,800,000');

// 4. Social-only detection vs portal URL extraction
assert.equal(isSocialOnlyPost('https://www.facebook.com/share/p/1Lf4cyBWno/', false), true);
assert.equal(isSocialOnlyPost('https://www.facebook.com/share/p/1Lf4cyBWno/', true), false);
assert.equal(
	isSocialOnlyPost(
		'https://www.casarealbienesraicesmx.com/p/11681656-Oficina-en-Renta-en-Mirador',
		false
	),
	false
);
assert.deepEqual(
	extractNonSocialUrls(
		'Mira https://www.facebook.com/share/p/123 y https://www.easybroker.com/mx/listings/casa-cantera'
	),
	['https://www.easybroker.com/mx/listings/casa-cantera']
);

// 5. Deterministic ID & semantic dedup
const idA = buildWaPropertyDocId('sha_img_1');
const idB = buildWaPropertyDocId('sha_img_1');
assert.equal(idA, idB);
assert.match(idA, /^WA-[A-Z0-9]{8}$/);

const dupHit = isSemanticDuplicate(
	{
		agentPhone: '6144270102',
		colonia: 'Las Gránjas',
		price: 2_300_000,
		timestampMs: baseTs
	},
	[
		{
			docId: 'WA-TEST0001',
			agentPhone: '5216144270102',
			colonia: 'Las Granjas',
			price: 2_250_000, // ~2.2% diff -> within 5%
			waPublishedAtMs: baseTs - 3 * 86_400_000
		}
	],
	30
);
assert.equal(dupHit?.docId, 'WA-TEST0001');

// 6. White-label brand stripping
assert.equal(
	stripAgencyBrands('Hermosa casa con Century 21 y Match Home en Chihuahua'),
	'Hermosa casa con y en Chihuahua'
);

console.log('✅ All waGroupBundler tests passed!');
