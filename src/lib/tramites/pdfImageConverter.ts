/**
 * Conversor puro cliente/Node de imágenes a PDF tamaño Carta (US Letter: 612 x 792 pt)
 * usando importación dinámica de `pdf-lib`, más normalización de nombres inmutables.
 * Sin imports de `$app/*` ni `$env/*` para pruebas directas en Node.
 */

export const LETTER_WIDTH_PT = 612;
export const LETTER_HEIGHT_PT = 792;
export const STANDARD_MARGIN_PT = 36;

export interface ConvertImagePdfOptions {
	ineMode200?: boolean;
}

export interface PreparedTramiteFile {
	bytes: Uint8Array;
	mimeType: 'application/pdf';
	originalName: string;
	safeFileName?: string;
	convertedFromImage: boolean;
}

export function buildImmutableTramiteFilename(
	reqId: string | undefined,
	originalName: string,
	todayIso?: string
): string {
	const date = (todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
	const reqPrefix = (reqId || 'DOC_AUTO')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-zA-Z0-9_-]/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_|_$/g, '')
		.slice(0, 32) || 'DOC_AUTO';

	const withoutExt = String(originalName || 'documento')
		.replace(/\.[^/.]+$/, '');

	const cleanBase = withoutExt
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-zA-Z0-9_-]+/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_|_$/g, '')
		.slice(0, 48) || 'documento';

	return `${date}_${reqPrefix}_${cleanBase}.pdf`;
}

export function computeLetterPlacement(
	imgWidth: number,
	imgHeight: number,
	options?: ConvertImagePdfOptions
): { x: number; y: number; width: number; height: number } {
	const maxWidth = LETTER_WIDTH_PT - STANDARD_MARGIN_PT * 2; // 540 pt
	const maxHeight = LETTER_HEIGHT_PT - STANDARD_MARGIN_PT * 2; // 720 pt

	const safeW = Math.max(1, imgWidth);
	const safeH = Math.max(1, imgHeight);

	let scale: number;
	if (options?.ineMode200) {
		// Formato INE 200% color (Chihuahua Notaría/Infonavit):
		// 85.6mm * 2 = 171.2mm ≈ 485 pt de ancho; si viene vertical (frente+reverso), permite hasta 680 pt alto.
		const targetWidth = 485;
		const targetMaxHeight = safeW >= safeH ? 340 : 680;
		scale = Math.min(targetWidth / safeW, targetMaxHeight / safeH);
		// Clamping estricto a márgenes Carta (540 x 720)
		const clampedScale = Math.min(maxWidth / safeW, maxHeight / safeH);
		scale = Math.min(scale, clampedScale);
	} else {
		scale = Math.min(maxWidth / safeW, maxHeight / safeH);
	}

	const width = safeW * scale;
	const height = safeH * scale;
	const x = (LETTER_WIDTH_PT - width) / 2;
	const y = (LETTER_HEIGHT_PT - height) / 2;

	return { x, y, width, height };
}

export async function convertImageBytesToLetterPdf(
	bytes: Uint8Array,
	mimeType: 'image/jpeg' | 'image/png',
	options?: ConvertImagePdfOptions
): Promise<Uint8Array> {
	const { PDFDocument } = await import('pdf-lib');
	const pdfDoc = await PDFDocument.create();
	const page = pdfDoc.addPage([LETTER_WIDTH_PT, LETTER_HEIGHT_PT]);

	const embedded =
		mimeType === 'image/png'
			? await pdfDoc.embedPng(bytes)
			: await pdfDoc.embedJpg(bytes);

	const box = computeLetterPlacement(embedded.width, embedded.height, options);
	page.drawImage(embedded, box);

	return await pdfDoc.save();
}

async function transcodeBrowserImageToPngBytes(file: File): Promise<Uint8Array> {
	if (typeof document === 'undefined') {
		throw new Error(`Formato de imagen no soportado fuera del navegador: ${file.type || file.name}`);
	}

	const canvas = document.createElement('canvas');
	const ctx = canvas.getContext('2d');
	if (!ctx) {
		throw new Error('No se pudo inicializar el lienzo para convertir la imagen a PNG.');
	}

	let width = 0;
	let height = 0;
	let drawn = false;

	if (typeof createImageBitmap === 'function') {
		const bitmap = await createImageBitmap(file);
		width = bitmap.width;
		height = bitmap.height;
		canvas.width = width;
		canvas.height = height;
		ctx.drawImage(bitmap, 0, 0);
		if (typeof bitmap.close === 'function') bitmap.close();
		drawn = true;
	}

	if (!drawn) {
		const objectUrl = URL.createObjectURL(file);
		try {
			const img = await new Promise<HTMLImageElement>((resolve, reject) => {
				const el = new Image();
				el.onload = () => resolve(el);
				el.onerror = () => reject(new Error('No se pudo decodificar la imagen seleccionada.'));
				el.src = objectUrl;
			});
			width = img.naturalWidth || img.width;
			height = img.naturalHeight || img.height;
			canvas.width = width;
			canvas.height = height;
			ctx.drawImage(img, 0, 0);
		} finally {
			URL.revokeObjectURL(objectUrl);
		}
	}

	const pngBlob = await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (blob) resolve(blob);
				else reject(new Error('No se pudo exportar la imagen convertida a PNG.'));
			},
			'image/png'
		);
	});

	return new Uint8Array(await pngBlob.arrayBuffer());
}

export async function prepareFileForTramiteUpload(
	file: File,
	options?: ConvertImagePdfOptions
): Promise<PreparedTramiteFile> {
	const typeLower = (file.type || '').toLowerCase();
	const nameLower = (file.name || '').toLowerCase();

	if (typeLower === 'application/pdf' || nameLower.endsWith('.pdf')) {
		return {
			bytes: new Uint8Array(await file.arrayBuffer()),
			mimeType: 'application/pdf',
			originalName: file.name,
			convertedFromImage: false
		};
	}

	if (
		typeLower === 'image/jpeg' ||
		typeLower === 'image/jpg' ||
		nameLower.endsWith('.jpg') ||
		nameLower.endsWith('.jpeg')
	) {
		const rawBytes = new Uint8Array(await file.arrayBuffer());
		const pdfBytes = await convertImageBytesToLetterPdf(rawBytes, 'image/jpeg', options);
		return {
			bytes: pdfBytes,
			mimeType: 'application/pdf',
			originalName: file.name,
			convertedFromImage: true
		};
	}

	if (typeLower === 'image/png' || nameLower.endsWith('.png')) {
		const rawBytes = new Uint8Array(await file.arrayBuffer());
		const pdfBytes = await convertImageBytesToLetterPdf(rawBytes, 'image/png', options);
		return {
			bytes: pdfBytes,
			mimeType: 'application/pdf',
			originalName: file.name,
			convertedFromImage: true
		};
	}

	if (typeLower.startsWith('image/') || nameLower.endsWith('.webp')) {
		const pngBytes = await transcodeBrowserImageToPngBytes(file);
		const pdfBytes = await convertImageBytesToLetterPdf(pngBytes, 'image/png', options);
		return {
			bytes: pdfBytes,
			mimeType: 'application/pdf',
			originalName: file.name,
			convertedFromImage: true
		};
	}

	throw new Error('Formato no soportado. Selecciona un PDF o imagen JPG, PNG o WEBP.');
}
