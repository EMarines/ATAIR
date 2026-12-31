import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	buildAutoFolderName,
	extractPrimarySurname,
	extractPropertyAutofill,
	filterCrmContacts,
	filterCrmProperties,
	MIN_CRM_SEARCH_CHARS
} from '../src/lib/tramites/nuevoTramiteUtils';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`PASS ${passed}: ${name}`);
}

test('extractPrimarySurname preserves Spanish compound particles and falls back to name', () => {
	assert.equal(extractPrimarySurname({ name: 'Jorge', lastname: 'Espinoza Iglesias' }), 'Espinoza');
	assert.equal(extractPrimarySurname({ name: 'Ana', lastname: 'De la Cruz Ramírez' }), 'De la Cruz');
	assert.equal(extractPrimarySurname({ name: 'Luis', lastname: 'Del Río Pérez' }), 'Del Río');
	assert.equal(extractPrimarySurname({ name: 'María', lastname: 'San Martín López' }), 'San Martín');
	assert.equal(extractPrimarySurname({ name: 'Jorge De la Torre', lastname: '' }), 'De la Torre');
	assert.equal(extractPrimarySurname(null), '');
});

test('buildAutoFolderName formats Apellido Comprador - Apellido Vendedor', () => {
	assert.equal(
		buildAutoFolderName(
			{ name: 'Jorge', lastname: 'Espinoza Iglesias' },
			{ name: 'Flora', lastname: 'Muñoz Soto' }
		),
		'Espinoza - Muñoz'
	);
	assert.equal(buildAutoFolderName({ name: 'Jorge', lastname: 'Espinoza' }, null), '');
});

test('filterCrmContacts enforces 3-char minimum and matches accents/phones/emails', () => {
	const contacts = [
		{ id: 'c1', name: 'José', lastname: 'Pérez', telephon: '614-123-4567', email: 'jose@mail.com' },
		{ id: 'c2', name: 'Flora', lastname: 'Muñoz', telephon: '6149876543', email: 'flora@correo.mx' }
	];
	assert.equal(MIN_CRM_SEARCH_CHARS, 3);
	assert.deepEqual(filterCrmContacts(contacts, 'jo'), { active: false, results: [] });
	assert.deepEqual(filterCrmContacts(contacts, '  p '), { active: false, results: [] });

	const byAccent = filterCrmContacts(contacts, 'perez');
	assert.equal(byAccent.active, true);
	assert.equal(byAccent.results.length, 1);
	assert.equal(byAccent.results[0].id, 'c1');

	const byPhone = filterCrmContacts(contacts, '987');
	assert.equal(byPhone.results[0].id, 'c2');

	const byEmail = filterCrmContacts(contacts, 'flora@');
	assert.equal(byEmail.results[0].id, 'c2');
});

test('filterCrmProperties enforces 3-char minimum and matches title/clave/colonia/street', () => {
	const props = [
		{
			docId: 'p1',
			public_id: 'MH-104',
			title: 'Casa amplia en Las Granjas',
			colonia: 'Las Granjas',
			location: { name: 'Las Granjas', street: 'Calle Cedro', exterior_number: '1514-1', postal_code: '31160' },
			price: 2150000,
			lot_size: 160,
			construction_size: 120
		}
	];
	assert.deepEqual(filterCrmProperties(props, 'gr'), { active: false, results: [] });
	assert.equal(filterCrmProperties(props, 'cedro').results.length, 1);
	assert.equal(filterCrmProperties(props, 'mh-104').results.length, 1);

	const autofill = extractPropertyAutofill(props[0]);
	assert.equal(autofill.propertyId, 'p1');
	assert.equal(autofill.calle, 'Calle Cedro');
	assert.equal(autofill.numeroOficial, '1514-1');
	assert.equal(autofill.colonia, 'Las Granjas');
	assert.equal(autofill.codigoPostal, '31160');
	assert.equal(autofill.precioORenta, 2150000);
	assert.equal(autofill.superficieTerrenoM2, 160);
	assert.equal(autofill.superficieConstruccionM2, 120);
});

test('Static regressions: NuevoTramiteModal enforces auto folder, 3-char CRM lookup, and links', () => {
	const modalSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/lib/components/tramites/NuevoTramiteModal.svelte'),
		'utf8'
	);
	assert.ok(modalSrc.includes('buildAutoFolderName(selectedBuyer, selectedSeller)'));
	assert.ok(!modalSrc.includes('folderManuallyEdited'));
	assert.ok(modalSrc.includes('href="/contacts/new"'));
	assert.ok(modalSrc.includes('href="/subir-propiedad"'));
	assert.ok(modalSrc.includes('disabled={!canSubmit}'));
	assert.ok(modalSrc.includes('readonly'));

	const svcSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/lib/tramites/tramiteService.ts'),
		'utf8'
	);
	assert.ok(svcSrc.includes('compradorEmail?: string;'));
	assert.ok(svcSrc.includes('vendedorEmail?: string;'));
	assert.ok(svcSrc.includes('superficieTerrenoM2'));
});

console.log(`\nALL ${passed} NUEVO TRAMITE TESTS PASSED!`);
