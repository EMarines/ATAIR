export interface Contact {
  budget: string | number;
  color?: string;
  comContact: string;
  contactStage: string;
  contactType?: string;
  contMode?: string;
  createdAt: number;
  email: string;
  halfBathroom: string | number;
  id?: string;
  isActive?: boolean;
  inactiveReason?: 'pausado' | 'ya_compro' | 'no_interesa' | '' | null;
  pausedAt?: number | null;
  reactivateAt?: number | null;
  lastContact?: number;
  lastname: string;
  lastResponse?: number;
  locaProperty: string[];
  modePay: string;
  name: string;
  notes?: string;
  procedencia?: string;
  company?: string;
  inmobiliaria?: string;
  operationalRole?: string;
  numBaths: string | number;
  numBeds: string | number;
  numParks: string | number;
  propCont?: string;
  publicUrl?: string; 
  rangeProp: string;
  selecMC: string;
  selecTO?: string;
  selecTP: string;
  sendedProperties?: string[];
  tagsProperty: string[];
  telephon: string;
  title?: string;
  typeContact: string;
  typeOperation?: string;
  typeProperty?: string;
  // 🔥 NUEVOS: Campos para sincronización con Google Contacts
  googleContactId?: string;     // ID del contacto en Google Contacts
  googleSyncedAt?: number;      // Timestamp de última sincronización
  googleSyncStatus?: 'pending' | 'synced' | 'error';  // Estado de sincronización
  // 🧭 ATAIR Connect (Zernio / Meta Ads CTWA / Eva)
  plazaId?: string;
  associatedId?: string;
  phoneLast10?: string;
  waConversationId?: string;
  waServiceWindowUntilMs?: number;
  waLastAdEntryMs?: number;
  waFreeEntryWindowUntilMs?: number;
  waAdAttribution?: {
    sourceType: string;
    sourceId?: string;
    headline?: string;
    body?: string;
    sourceUrl?: string;
    ctwaClid?: string;
    campaignId?: string;
    campaignName?: string;
    adSetName?: string;
    capturedAtMs: number;
  };
  evaSendingAtMs?: number;
  evaPausedUntilMs?: number;
  evaLastSentAtMs?: number;
  evaTurnCount?: number;
  isTestLead?: boolean;
  evaProfile?: {
    urgency?: 'inmediata' | '1_3_meses' | '3_6_meses' | 'explorando' | null;
    preApproved?: boolean | null;
    hasPropertyToSell?: boolean | null;
    coloniaQuery?: string | null;
    lastQualifiedAtMs?: number;
    lastIntent?: string;
  };
  behavioralAlerts?: {
    viewsByProperty?: Record<
      string,
      { count: number; firstViewedAtMs: number; lastViewedAtMs: number }
    >;
    lastAlertAtMs?: number;
    lastAlertPropertyId?: string;
    lastAlertReason?: 'reopen' | 'dormant_revival' | 'reopen_and_dormant';
  };
  metaCapi?: {
    lastAdEntryMs?: number;
    leadSubmittedAtMs?: number;
    qualifiedLeadAtMs?: number;
    lastEventId?: string;
    lastEventName?: 'LeadSubmitted' | 'QualifiedLead';
    lastDispatchedAtMs?: number;
    lastError?: string | null;
  };
}

export interface PropertyFB {
  areaTotal?: string;           // Terreno
  areaBuilding?: string;        // Construcción
  bathroom?: string;
  beds?: string;
  binnacle?: string[];
  claveEB?: string;
  claveMH?: string;
  colonia?: string;
  color?: string;
  contactStage?: string;         // Etapa de Contacto
  createdAt?: string;
  description?: string;
  halfBathroom?: string;
  id?: string;
  locaProperty?: string[];  
  nameProperty?: string;
  park?: string;
  price?: string;
  selecTP?: string;            // Tipo de Propiedad
  selecTO?: string;              // Tipo de Operación
  tagsProperty?: string[];
  title?: string;
  typeSaller?: string;
  typeContact?: string;
  urlImage?: string;
  urlProp?: string;
  urlSinergy?: string;
}

export interface PropertyEB {    
  created_at: number,
  lot_size: number,
  public_url: string,
  construction_size: number,
  description: string,
  agent: string,
  public_id: string,
  property_status: string,
  title: string,
  // title_image_full: string,
  title_image_thumb: string,
  bedrooms: number,
  bathrooms: number,
  parking_spaces: number,
  half_bathrooms: number,
  location: {
      name: string,
      latitude: number,
      longitude: number,
      street: string,
      postal_code: string,
      show_exact_location: boolean,
      exterior_number: string,
      interior_number: string
    },
  property_type: string,
  updated_at: string,
  // show_prices: boolean,
  // share_commission: boolean,
  tags: string[],
  operations: [
    {
      type: string,
      amount: number,
      formated_amount: string,
      currency: string,
      unit: string,
      commission: {
        type: string,
        value: number,
        currency: string
      }
    },
    {
      type: string,
      amount: number,
      formated_amount: string,
      currency: string,
      period: string
    }
  ],
  property_images?: Array<{ url: string }>;
}

export type PropertyPauseReason =
  | 'En trámite de venta'
  | 'Apartada'
  | 'Pausa del propietario'
  | 'Otro'
  | string;

export interface Property {    
  id?: string,
  docId?: string,
  clavePropiedad?: string,
  claveEB?: string,
  claveMH?: string,
  easybroker_id?: string,
  agent?: string,
  bathrooms?: number,
  bedrooms?: number,
  budget?: number,
  construction_size?: number,
  created_at?: number | string,
  description?: string,
  half_bathrooms?: number,
  location?: string | { name: string; show_exact_location?: boolean },  //Colonia
  show_exact_location?: boolean,
  associatedId?: string,
  plazaId?: string,
  lot_size?: number,
  parking_spaces?: number,
  price?: number,
  property_status?: string,
  isPaused?: boolean,
  pauseReason?: PropertyPauseReason,
  pauseNote?: string,
  pausedAt?: number | null,
  acceptedPaymentModes?: string[],
  property_type?: string,
  public_id: string,
  public_url?: string,
  range?: string,
  selecMC?: string,
  selecTO?: string,
  selecTP?: string,
  tags?: string[],
  title?: string,
  title_image_thumb?: string,
  updated_at?: string,
  source?: 'easybroker' | 'easybroker_mls' | 'synergy' | 'external' | 'direct' | string,
  sourceName?: string,
  isOwn?: boolean,
  // Campos específicos de L2 (propertiesEB) y enlace bidireccional L2 <-> L1
  agencyName?: string,
  agentName?: string,
  agentPhone?: string,
  ebUrl?: string,
  ebPublishedText?: string,
  ebPublishedAtMs?: number | null,
  capturedAtMs?: number | null,
  sharedCommissionPct?: number,
  commissionNote?: string,
  eb_status?: 'new' | 'requested' | 'in_l1' | string,
  inL1?: boolean,
  l1DocId?: string | null,
  movedToL1AtMs?: number | null,
  fromPropertiesEB?: boolean,
  ebSourceDocId?: string | null,
  movedFromEBAtMs?: number | null,
  waRequestedAtMs?: number | null,
  waReconfirmedAtMs?: number | null,
  // Campos específicos de L2 (propertiesWA - Grupos de WhatsApp) y enlace bidireccional L2 <-> L1
  waGroupJid?: string,
  waGroupName?: string,
  waGroupsSeen?: Array<{ jid: string; name: string; tsMs: number }>,
  waMessageIds?: string[],
  waMediaSha256s?: string[],
  waRawText?: string,
  waContentType?: 'flyer' | 'photo_text' | 'portal_link' | 'text_only' | string,
  waSourceUrl?: string | null,
  waPublishedAtMs?: number | null,
  wa_status?: 'new' | 'requested' | 'in_l1' | 'dismissed' | string,
  fromPropertiesWA?: boolean,
  waSourceDocId?: string | null,
  movedFromWAAtMs?: number | null,
  ebMatchId?: string | null,
  [key: string]: any,
}

export interface WaGroupConfigItem {
  jid: string;
  name: string;
  enabled: boolean;
  participantCount?: number;
  lastMessageTime?: string;
  lastProcessedTsMs?: number;
}

export interface WaGroupSettings {
  enabledGroups: WaGroupConfigItem[];
  lookbackDays: number;
  includeFacebookLinks?: boolean;
  lastSyncAtMs?: number;
  lastSyncSummary?: Record<string, any>;
  updatedAtMs?: number;
}

export interface EbColleague {
  id: string;
  agencyName: string;
  agentName: string;
  phone: string;
  updatedAtMs: number;
}

export interface Binnacle {
  id?: string;
  date: number;
  createdAt?: number | string | { toMillis?: () => number; seconds?: number };
  action?: string;
  comment?: string;
  to?: string;
  contactId?: string;
  direction?: 'inbound' | 'outbound';
  channel?: string;
  messageType?: string;
  messageId?: string;
  fromPhone?: string;
  waEventId?: string;
  mediaUrl?: string;
  mediaPath?: string;
  mediaType?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  summary?: string;
  actorType?: 'human' | 'agent' | 'system';
  actorId?: string;
  evidence?: string;
  auditStatus?: 'ok' | 'needs_review' | 'blocked';
  transcript?: string;
  transcribedBy?: string;
}

export interface WaAttachment {
  url: string;
  path: string;
  mimeType: string;
  filename: string;
  sizeBytes?: number;
  mediaType?: string;
}

export interface WaEvent {
  id?: string;
  contactId: string;
  direction: 'inbound' | 'outbound';
  channel: string;
  messageType: string;
  messageId?: string;
  fromPhone?: string;
  toPhone?: string;
  recipientPhoneId?: string;
  recipientDisplayPhone?: string;
  text: string;
  summary?: string;
  timestampMs: number;
  attachments?: WaAttachment[];
  hasAttachments: boolean;
  binnacleId?: string;
  createdAt: number;
  updatedAt?: number;
  status?: 'processing' | 'ready_to_forward' | 'forwarded';
  processingStartedAtMs?: number;
  n8nForwardRequired?: boolean;
  n8nForwardedAtMs?: number | null;
  actorType?: 'human' | 'agent' | 'system';
  actorId?: string;
  evidence?: string;
  auditStatus?: 'ok' | 'needs_review' | 'blocked';
  transcript?: string;
  transcribedBy?: string;
}

export interface CopilotoTodoMeta {
  contactId: string;
  fullName: string;
  telephon: string;
  stage: 'E1' | 'E2' | 'E3' | 'E4' | 'PAU' | string;
  priority?: number;
  runDate: string;
  action: string;
  objective: string;
  why: string;
  recommendedExecution: 'call' | 'whatsapp' | 'e3_form' | string;
  whatsappDraft: string;
  suggestedStageChange?: 'NONE' | 'E2' | 'E3' | 'E4' | 'IN' | 'PAU' | string;
  propertyIds?: string[];
  propertyLinks?: string[];
  e3FormUrl?: string;
  callsWithoutReply?: number;
  propertySendsWithoutReply?: number;
  isE1Over10Days?: boolean;
  e1Step?: 'send_options' | 'followup_call' | string;
  e2Step?: 'send_options' | 'followup_call' | string;
  missingProfileFields?: string[];
  askIfSellingProperty?: boolean;
  isColdOver180Days?: boolean;
  isColdOver2y?: boolean;
  coldStep?: 'step1_check' | 'step2_send_link' | 'post_step2_inactive' | string;
  repliedToStep1?: boolean;
  daysSinceLastTouch?: number | null;
  lastTouchMs?: number | null;
  isE4SaturationCheckIn?: boolean;
  e4SaturationStep?: 'recalibration_call' | 'post_checkin_inactive' | string;
  isPausedCheckIn?: boolean;
  pausedReactivateAt?: number | null;
  inboundStopIntent?: 'none' | 'pause' | 'stop' | string;
  inboundStopReason?: string;
  lastInboundText?: string;
  proposedClose?: boolean;
  proposedCloseReason?: string;
  proposedCloseAt?: number;
  executedAt?: number;
  waWindowExpiresAtMs?: number | null;
  lastInboundMs?: number | null;
  lastZernioWamid?: string | null;
  lastZernioDeliveryType?: 'free_text' | 'template' | string;
  lastZernioTemplateName?: string | null;
}

export interface Todo {
  id: string;
  task: string;
  endTask: number; // Timestamp combinado (siempre existe, usa 00:00 si no hay hora)
  timeString?: string; // HH:MM - SOLO si el usuario la especificó
  timeTask?: string; // Agregar timeTask como propiedad opcional para compatibilidad
  notes?: string;
  isCompleted: boolean;
  createdAt: number;
  type?: string;
  user?: string;
  stage?: number | string; // Agregar stage como propiedad opcional (puede ser number o string)
  googleTaskId?: string;
  googleEventId?: string;
  source?: string;
  recurrence?: 'NONE' | 'DAILY' | 'WEEKDAYS' | 'WEEKLY' | 'MONTHLY' | 'YEARLY' | string;
  completedAt?: number | null;
  order?: number;
  copilotoMeta?: CopilotoTodoMeta;
}


export type ContactOption = "Posobles_Interesados" | "Por_Enviar" | "Ya_Se_Envió";

export type SystStatus = "" | "updateContact" | "sendProps" | "sendProp" | "sendComm" | "addContact" | "msgGratitude" | "addSchedule"; 

export interface SearchEvent {
  target: {
      value: string;
  }
}

export interface ContactPageState {
  searchTerm: string;
  isLoading: boolean;
  error: Error | null;
}

export interface AddContactEvents {
  success: {
      contact: Contact;
  };
  error: {
      error: Error;
  };
  cancel: void;
}

export interface ConfiguracionEmpresa {
  companyName: string;
  logoUrl: string;
  faviconUrl: string;
  slogan: string;
  agentName: string;
  companyUrl: string;
  phoneNumber: string;
  whatsapp: string;
  email: string;
  address: {
    street: string;
    city: string;
    state: string;
    zipCode: string;
    country: string;
  };
  socialMedia: {
    facebook: string;
    instagram: string;
    linkedin: string;
  };
}

// // Exportar directamente el objeto de configuración
// export const empresa: ConfiguracionEmpresa = {
//   "companyName": "Match Home",
//   "logoUrl": "/logos/matchhome-logo.png",
//   "faviconUrl": "/favicon-matchhome.png",
//   "slogan": "¡Tu Patrimonio en Buenas Manos!",
//   "agentName": "Enrique Marines",
//   "companyUrl": "https://www.matchhome.net/",
//   "phoneNumber": "(614) 540 4003",
//   "whatsapp": "(614) 540 4003",
//   "email": "matchhome@hotmail.com",
//   "address": {
//     "street": "Ave. Francisco Villa # 5700",
//     "city": "Chihuahua",
//     "state": "Chih.",
//     "zipCode": "61203",
//     "country": "México"
//   },
//   "socialMedia": {
//     "facebook": "https://www.facebook.com/matchhomemx",
//     "instagram": "https://www.instagram.com/matchhomemx",
//     "linkedin": "https://www.linkedin.com/company/match-home"
//   }
// };

