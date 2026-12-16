export const CATALOG_AMENITIES = [
  "Una planta",
  "Recamara en planta baja",
  "Frente a parque",
  "Fraccionamiento privado",
  "Nueva",
  "Lista para habitar",
  "Oportunidad",
  "Alberca",
  "Sobre Avenida Principal",
  "Patio amplio"
] as const;

export const tags = [...CATALOG_AMENITIES];

export function detectCatalogAmenities(text: string, existing: string[] = []): string[] {
  if (!text) return Array.isArray(existing) ? existing : [];
  
  const t = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const matched = new Set<string>(Array.isArray(existing) ? existing : []);

  // 1. Una planta
  if (/\b(una\s*planta|1\s*planta|un\s*solo\s*piso|1\s*solo\s*piso|un\s*piso|1\s*piso|planta\s*unica|una\s*sola\s*planta)\b/.test(t)) {
    matched.add('Una planta');
  }

  // 2. Recamara en planta baja
  if (/\b(recamara\s*(en\s*)?(pb|planta\s*baja)|habitacion\s*(en\s*)?(pb|planta\s*baja)|cuarto\s*(en\s*)?(pb|planta\s*baja)|dormitorio\s*(en\s*)?(pb|planta\s*baja)|recamara\s*abajo|recamaras\s*(en\s*)?(pb|planta\s*baja))\b/.test(t)) {
    matched.add('Recamara en planta baja');
  }

  // 3. Frente a parque
  if (/\b(frente\s*(a(l)?\s*)?parque|vista\s*a(l)?\s*parque|junto\s*a(l)?\s*parque|a\s*pasos\s*del\s*parque|frente\s*a(l)?\s*area\s*verde)\b/.test(t)) {
    matched.add('Frente a parque');
  }

  // 4. Fraccionamiento privado
  if (/\b(fracc(ionamiento)?\s*(privado|cerrado)|privada|colonia\s*privada|acceso\s*controlado|caseta(\s*de)?\s*(vigilancia|seguridad)|seguridad\s*24\s*[\/-]?\s*7|vigilancia\s*24\s*[\/-]?\s*7|condominio\s*cerrado|coto)\b/.test(t)) {
    matched.add('Fraccionamiento privado');
  }

  // 5. Nueva
  if (/\b(nueva|nuevo|a\s*estrenar|para\s*estrenar|por\s*estrenar|recien\s*construid[ao]|preventa)\b/.test(t)) {
    matched.add('Nueva');
  }

  // 6. Lista para habitar
  if (/\b(lista\s*para\s*(habitar|mudarse|entregar|entrar)|llave\s*en\s*mano|equipada\s*y\s*lista|para\s*habitarse)\b/.test(t)) {
    matched.add('Lista para habitar');
  }

  // 7. Oportunidad
  if (/\b(oportunidad|ganga|remate|precio\s*de\s*oportunidad|debajo\s*de(l)?\s*avaluo|por\s*debajo\s*de\s*su\s*valor)\b/.test(t)) {
    matched.add('Oportunidad');
  }

  // 8. Alberca
  if (/\b(alberca|piscina|pool)\b/.test(t)) {
    matched.add('Alberca');
  }

  // 9. Sobre Avenida Principal
  if (/\b(sobre\s*ave(nida)?|avenida\s*principal|sobre\s*blvd|sobre\s*boulevard|sobre\s*calle\s*principal|arteria\s*principal)\b/.test(t)) {
    matched.add('Sobre Avenida Principal');
  }

  // 10. Patio amplio
  if (/\b(patio\s*(amplio|grande|enorme|espacioso)|(amplio|grande|enorme|espacioso)\s*patio|mucho\s*patio|buen\s*patio|patio\s*trasero\s*(amplio|grande))\b/.test(t)) {
    matched.add('Patio amplio');
  }

  // Normalizar variaciones en existing
  for (const item of (Array.isArray(existing) ? existing : [])) {
    const itemNorm = (item || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (const cat of CATALOG_AMENITIES) {
      const catNorm = cat.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (itemNorm === catNorm) {
        matched.add(cat);
      }
    }
  }

  return Array.from(matched);
}

const STANDARD_SALE_PAYMENT_MODES = [
  "Contado",
  "Crédito Hipotecario",
  "Infonavit",
  "Fovissste",
  "Cofinavit"
] as const;

const PAYMENT_MODE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "Contado", regex: /\b(contado|recurso(?:s)?\s+propio(?:s)?|efectivo)\b/ },
  {
    label: "Crédito Hipotecario",
    regex: /\b(creditos?\s+(?:de\s+)?banc[oa]s?|creditos?\s+bancari[oa]s?|creditos?\s+hipotecari[oa]s?|hipotecari[oa]s?|bancari[oa]s?|con\s+(?:el\s+)?banco)\b/
  },
  { label: "Infonavit", regex: /\binfonavit\b/ },
  { label: "Fovissste", regex: /\bfovissste\b/ },
  { label: "Cofinavit", regex: /\bcofinavit\b/ }
];

const PAYMENT_NEGATION_START_RE =
  /\b(?:no\s+(?:se\s+)?(?:acepta(?:n)?|aplica(?:n)?|recibe(?:n)?|califica(?:n)?|pasa(?:n)?|entra(?:n)?|admit(?:e|en))|tampoco(?:\s+(?:se\s+)?(?:acepta(?:n)?|aplica(?:n)?|recibe(?:n)?|pasa(?:n)?|entra(?:n)?))?|no\s+credito(?:s)?|no\s+infonavit|no\s+fovissste|no\s+cofinavit|no\s+bancari[oa]s?|no\s+hipotecari[oa]s?|no\s+contado|sin\s+credito(?:s)?|sin\s+opcion\s+a\s+credito|excepto|menos)\b/;

const PAYMENT_POSITIVE_TRIGGER_RE =
  /\b(?:solo|solamente|unicamente|exclusivamente|si\s+(?:se\s+)?acepta(?:n)?|acepta(?:n)?|se\s+acepta(?:n)?|aplica(?:n)?|se\s+aplica(?:n)?|se\s+recibe(?:n)?|recibe(?:n)?|admit(?:e|en)|pagable\s+con|se\s+vende\s+de)\b/;

const ALL_CREDITS_OPEN_RE =
  /\b(?:todos?\s+(?:los\s+)?creditos?|cualquier\s+(?:tipo\s+de\s+)?credito|todo\s+tipo\s+de\s+credito|acepta(?:n)?\s+todos?\s+(?:los\s+)?creditos?|aplica(?:n)?\s+todos?\s+(?:los\s+)?creditos?)\b/;

const GENERIC_NO_CREDITS_RE =
  /\b(?:no\s+(?:se\s+)?(?:acepta(?:n)?|aplica(?:n)?|recibe(?:n)?|califica(?:n)?|admit(?:e|en))\s+(?:ningun\s+)?(?:tipo\s+de\s+)?creditos?\b(?!\s+(?:(?:de\s+)?(?:infonavit|fovissste|cofinavit|banc[oa]s?|issfam|pensiones|imss)|bancari[oa]s?|hipotecari[oa]s?|gubernamental|institucional|social))|sin\s+(?:ningun\s+)?(?:tipo\s+de\s+)?creditos?\b|sin\s+opcion\s+a\s+creditos?\b|no\s+credito(?:s)?\b(?=\s*(?:$|[.,;|•])))/;

function matchSpecificPaymentModes(clause: string): string[] {
  const found: string[] = [];
  for (const { label, regex } of PAYMENT_MODE_PATTERNS) {
    if (regex.test(clause)) found.push(label);
  }
  return found;
}

/**
 * Detecta restricciones/formas de pago aceptadas desde título o descripción (solo Venta).
 * Vacío = sin restricción explícita (acepta todas las formas de pago).
 */
export function detectAcceptedPaymentModes(
  text: string,
  existing: string[] = [],
  operationType: string = ""
): string[] {
  const cleanExisting = Array.isArray(existing)
    ? Array.from(new Set(existing.map((m) => String(m || "").trim()).filter(Boolean)))
    : [];

  const opNorm = String(operationType || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  if (opNorm && (opNorm.includes("rent") || opNorm.includes("arrend"))) {
    return cleanExisting;
  }

  if (!text) return cleanExisting;

  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\r/g, "");

  const hasExplicitNegation = PAYMENT_NEGATION_START_RE.test(normalized) || GENERIC_NO_CREDITS_RE.test(normalized);
  if (ALL_CREDITS_OPEN_RE.test(normalized) && !hasExplicitNegation) {
    return cleanExisting;
  }

  const rawClauses = normalized
    .split(/[.;\n|•]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  const accepted = new Set<string>();
  const rejected = new Set<string>();
  let genericNoCredits = false;

  for (const clause of rawClauses) {
    // Dividir contrastes positivo <-> negativo y cláusulas de ubicación (ej. "No acepta Infonavit, solo crédito bancario")
    const subParts = clause
      .split(/\b(?=no\s+(?:se\s+)?(?:acepta|aplica|recibe|califica|pasa|entra|admit|credito|infonavit|fovissste|cofinavit|bancari|hipotecari|contado)|tampoco\b|excepto\b|menos\b|sin\s+(?:infonavit|fovissste|cofinavit|credito)|pero\s+no\b)|(?:,\s*|:\s*|\bpero\s+)(?=(?:solo|solamente|unicamente|exclusivamente|si\s+(?:se\s+)?acepta|acepta|se\s+acepta|aplica|se\s+aplica|recibe|se\s+recibe|admit|cerca\s+de|frente\s+a|junto\s+a|ubicad[oa]\b|al\s+lado\b|atras\s+de|detras\s+de)\b)/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const part of subParts) {
      if (GENERIC_NO_CREDITS_RE.test(part)) {
        genericNoCredits = true;
        continue;
      }

      if (PAYMENT_NEGATION_START_RE.test(part) || /\bpero\s+no\b/.test(part)) {
        const negModes = matchSpecificPaymentModes(part);
        for (const m of negModes) rejected.add(m);
        continue;
      }

      if (PAYMENT_POSITIVE_TRIGGER_RE.test(part)) {
        const posModes = matchSpecificPaymentModes(part);
        for (const m of posModes) accepted.add(m);
      }
    }
  }

  if (accepted.size === 0 && rejected.size === 0 && !genericNoCredits) {
    return cleanExisting;
  }

  let detected: string[];
  if (accepted.size > 0) {
    const filtered = Array.from(accepted).filter((m) => !rejected.has(m));
    const hasCredit = filtered.some((m) => m !== "Contado");
    if (hasCredit && !rejected.has("Contado") && !filtered.includes("Contado")) {
      filtered.unshift("Contado");
    }
    detected = filtered;
  } else if (genericNoCredits) {
    detected = ["Contado"];
  } else {
    detected = STANDARD_SALE_PAYMENT_MODES.filter((m) => !rejected.has(m));
  }

  if (detected.length === 0 || detected.length >= STANDARD_SALE_PAYMENT_MODES.length) {
    return cleanExisting;
  }

  const ordered = modePays.filter((m) => detected.includes(m) || cleanExisting.includes(m));
  return ordered.length > 0 ? ordered : cleanExisting;
}

export const typeContacts = [
    "Comprador",
    "Vendedor",
    "Arrendador",
    "Arrendatario",
    "Agente Inmobiliario",
    "Constructor",
    "Inversionista",
    "Otro"
];

export const operationalContactRoles = [
    "Valuador",
    "Broker bancario",
    "Notaría / Licenciado",
    "Tramitador Infonavit",
    "Tramitador Fovissste",
    "Gestor / Perito",
    "Otro"
];

export const modeContact = [
    "Lona en Propiedad",
    "Llamada",
    "WA",
    "Email",
    "Mensaje",
    "Presencial",
    "Facebook",
    "Instagram",
    "Recomendación",
    "Página Web"
];

export const typeProperties = [
    "Casa",
    "Departamento",
    "Terreno",
    "Local Comercial",
    "Oficina",
    "Bodega",
    "Edificio",
    "Rancho",
    "Otro"
];

export const modePays = [
    "Contado",
    "Crédito Hipotecario",
    "Infonavit",
    "Fovissste",
    "Cofinavit",
    "Otro"
];

export const oneToFive = ["1", "2", "3", "4", "5"];
export const oneToFour = ["1", "2", "3", "4"];
export const oneToThree = ["1", "2", "3"];

export const contStage = [
    "Etapa 1 · Primer Contacto",
    "Etapa 2 · Perfilamiento",
    "Etapa 3 · Filtro / Reactivación",
    "Etapa 4 · Búsqueda Activa",
    "Etapa 5 · Cierre",
    "Etapa 6 · Post-Venta",
    "Etapa 7 · En Pausa",
    "Etapa 8 · Inactivo"
];

export const arrendatarioStages = [
    "A1",
    "A2"
];

export const arrendatarioStageOptions = [
    "A1",
    "A2"
];

export const range = [
    "0 - 1,000,000",
    "1,000,000 - 2,000,000",
    "2,000,000 - 3,000,000",
    "3,000,000 - 4,000,000",
    "4,000,000 - 5,000,000",
    "5,000,000 - 7,000,000",
    "7,000,000 - 10,000,000",
    "10,000,000+"
];

export const operTypes = ["Venta", "Arrendador"];
