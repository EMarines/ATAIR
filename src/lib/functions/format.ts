export function toComaSep(number: string | number): string {
    return new Intl.NumberFormat('es-MX').format(Number(number));
}

export function normalizePhoneDigits(rawPhone: string | number | null | undefined): string {
	const digits = String(rawPhone ?? '').replace(/\D/g, '');
	if (digits.length === 13 && digits.startsWith('521')) {
		return digits.slice(3);
	}
	if (digits.length === 12 && digits.startsWith('52') && !digits.startsWith('521')) {
		return digits.slice(2);
	}
	return digits;
}

export function toTele(tel: string) {
	try {
		const digits = normalizePhoneDigits(tel);
		if (digits.length !== 10) return digits || String(tel ?? '');
		const res1 = digits.slice(0, 3);
		const res2 = digits.slice(3, 6);
		const res3 = digits.slice(6, 10);
		return (`${res1} ${res2} ${res3}`);
	} catch (error) {
		console.log(error);
		return '';
	}
}

export function cleanNumber(numToClean: string) {
	try {
		const newNumber = numToClean.replaceAll(",", "").replaceAll(" ", "").replaceAll("-", "").replaceAll("(", "").replaceAll(")", "");
		return newNumber;
		
	} catch (error) {
		console.log(error);
	}
}

export function cleanName(nomToClean: string) {
	try {
		const newNomber = nomToClean.trim().toLowerCase();
		return newNomber;

	} catch (error) {
		console.log(error);
	}
}

export function removeAccents(str: string) {
	return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
