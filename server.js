import 'dotenv/config';


// deps: express, airtable, googleapis, twilio, node-fetch, morgan, body-parser, cors
function assertEnv(name) {
  if (!process.env[name]) throw new Error(`Missing env: ${name}`);
}

// fail fast on critical secrets
['VAPI_API_KEY', 'VAPI_ASSISTANT_ID', 'VAPI_PHONE_NUMBER_ID', 'APP_SECRET'].forEach(assertEnv);

import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import morgan from 'morgan';
import fetch from 'node-fetch';
import twilio from 'twilio';
import { google } from 'googleapis';
import crypto from 'crypto';

import { tblClients, tblLeads } from './lib/airtable.js';
import {
  asStr,
  joinCsv,
  parseMulti,
  normalizeJob,
  normalizePhone,
  formatPhonePretty,
  extractFirstName
} from './lib/utils.js';
import {
  parseAddress,
  formatDisplayAddress,
  buildFullAddress,
  buildValidationAddressLine,
  validateAddressWithGoogle,
  getSingleAllowedState
} from './lib/address.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { registerVapiRoutes } from './routes/vapi.js';
import { registerOAuthRoutes } from './routes/oauth.js';
import { registerToolRoutes } from './routes/tools.js';
import { registerOpsRoutes } from './routes/ops.js';

// ─────────────────────────── ENV ───────────────────────────
const {
  PORT = 8080,
  TZ = 'America/New_York',

  // Twilio
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  TWILIO_MESSAGING_SERVICE_SID, // optional

  // Airtable
  AIRTABLE_API_KEY,
  AIRTABLE_BASE_ID,

  // Google OAuth2 (NOT service account)
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,

  // Vapi
  VAPI_API_KEY,
  VAPI_CALL_URL,                // e.g. https://api.vapi.ai/v1/call/phone
  VAPI_ASSISTANT_ID,            // your fixed assistant id
  VAPI_PHONE_NUMBER_ID,

  // App
  APP_SECRET                    // shared secret for tool routes
} = process.env;

const { twiml: Twiml } = twilio;

// ─────────────────────────── RESCHEDULE CONSTANTS ───────────────────────────
const TEXT_RESCHEDULE_CUTOFF_HOURS = 24;  // Allow SMS reschedule if >= 24h away
const VOICE_HARD_CUTOFF_HOURS = 3;       // Hard cutoff for voice reschedule (warn if < 3h)

// ─────────────────────────── APP ───────────────────────────
const app = express();
app.use(cors());
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json({ limit: '1mb' }));
app.use(morgan('tiny'));

// Airtable tables live in lib/airtable.js


// Field map — EXACT Airtable field names (DO NOT RENAME)
export const FIELD = {
  clients: {
    clientId:        'Client ID',
    name:            'Business Name',
    status:          'Status',
    primaryContact:  'Primary Contact',
    email:           'Business Email',
    firstToNotify:   'First-to-Notify',
    backupToNotify:  'Backup-to-Notify',
    afterHoursContact: 'After Hours Contact Phone',
    dids:            'Front Door DIDs',
    routing:         'Ring First?',
    timeout:         'Ring Timeout (sec)',
    urgentEnableRing: 'Urgent Enable Ring',
    timeZone:        'Time Zone',
    hours:           'Business Hours',
    zips:            'Service ZIPS',
    style:           'Booking Style',
    windows:         'Windows',
    voice:           'Voice',
    routingSchedule: 'Routing Schedule (JSON)',
    calendarProvider: 'Calendar Provider',
    cal:             'Calendar ID',
    calendarScopesGranted: 'Calendar Scopes Granted',
    googleRefresh:   'Google Refresh Token',
    calendarStatus:  'Calendar Status',
    calendarHealth:  'Calendar Health',
    calendarNotifyOwnerEnabled: 'Calendar Notify Owner Enabled',
    calendarNotifyAdminEnabled: 'Calendar Notify Admin Enabled',
    calendarLastSuccessfulAt: 'Calendar Last Successful At',
    calendarLastError: 'Calendar Last Error',
    calendarLastErrorAt: 'Calendar Last Error At',
    calendarLastTraceId: 'Calendar Last Trace ID',
    calendarLastCallId: 'Calendar Last Call ID',
    calendarReauthUrl: 'Calendar Reauth URL',
    calendarReauthTokenHash: 'Calendar Reauth Token Hash',
    calendarReauthExpiresAt: 'Calendar Reauth Expires At',
    calendarReauthUsedAt: 'Calendar Reauth Used At',
    calendarReauthAttempts: 'Calendar Reauth Attempts (24h)',
    urgentReminderCount: 'Urgent Reminder Count',
    urgentAckTimeout: 'Urgent Ack Timeout Minutes',
    allowedStates:   'Allowed States',
    onboarding:      'Onboarding Form Link',
    notes:           'Notes',
    notifyFrom:      'Notify From',
    // Legacy fields (keep for backward compatibility)
    owner:           'Business Phone',         // Deprecated: use firstToNotify
    escalationContact: 'Escalation Contact Phone', // Deprecated: use backupToNotify
    screen:          'Screen Owner?',
    calendarLastNotifiedAt: 'Calendar Last Notified At'
  },

  leads: {
    id:          'Lead ID',
    source:      'Source',
    callId:      'Call ID',
    client:      'Business (Client)',
    sourceDid:   'Source DID',
    name:        'Caller Name',
    caller:      'Caller Number',
    address:     'Service Address',
    addressRaw:  'Address Raw',
    addressValidated: 'Address Validated',
    addressValidatedBool: 'Address Validated?',
    addressValidationMeta: 'Address Validation Meta',
    job:         'Service Type',
    jobNorm:     'Job Type (normalized)',
    slot:        'Slot',
    startAt:     'Timestamp',
    status:      'Status',
    priority:    'Priority',
    scenarioTag: 'Scenario Tag',
    outcome:     'Outcome',
    failureCode: 'Failure Code',
    truthOK:     'Truth OK',
    dataQuality: 'Data Quality',
    desc:        'Access Notes',
    accessNotes: 'Access Notes',
    gcalEventId: 'GCal Event ID',
    tags:        'Tags (AI Keywords)',
    urgentFirstSentAt: 'Urgent First Sent At',
    urgentAckReceivedAt: 'Urgent Ack Received At',
    urgentIncidentStatus: 'Urgent Incident Status',
    urgentLadderStep: 'Urgent Ladder Step',
    urgentNextSendAt: 'Urgent Next Send At',
    urgentLastSentAt: 'Urgent Last Sent At',
    urgentLastError: 'Urgent Last Error',
    urgentNotifiedPhones: 'Urgent Notified Phones',
    urgentAckToken: 'Urgent Ack Token',
    transcript:  'Transcript',
    recording:   'Recording URL',
    // Additional fields
    createdAt:   'Created At',
    endAt:       'End At',
    rescheduleCount: 'Reschedule Count',
    updatedAt:   'Updated At',
    roof_age_text: 'Roof Age'
  },
  
  // LeadNote fields (stored in a separate table or as notes in Leads)
  // For now, we'll append notes to the Description field with timestamps
  // In a future migration, this could be a separate LeadNotes table
  leadNotes: {
    id:          'Note ID',
    leadId:      'Lead',                       // Linked record → Leads Ledger
    text:        'Text',
    createdBy:   'Created By',                 // "voice" | "sms" | "system"
    createdAt:   'Created At',
  }
};

// ── GOOGLE CALENDAR (OAuth2 per client) ───────────────────
function makeOAuthClient() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}

// ── OAuth State Security ───────────────────
/**
 * Generate a cryptographically secure random string for OAuth state parameter
 */
function randomSecureString(length = 32) {
  return crypto.randomBytes(length).toString('hex');
}

// ── DEBUG LOGGING HELPERS ───────────────────
function generateTraceId(callId = null) {
  if (callId) {
    return `trace-${callId}-${Date.now()}`;
  }
  return `trace-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

function logClientResolution(traceId, inboundDid, clientRecord) {
  const f = clientRecord.fields;
  const clientIdValue = asStr(f[FIELD.clients.clientId]);
  const businessName = asStr(f[FIELD.clients.name]);
  const primaryContactPhone = asStr(f['Primary Contact Phone'] || f[FIELD.clients.primaryContact] || '');
  const refreshToken = f[FIELD.clients.googleRefresh] || '';
  
  console.log(JSON.stringify({
    type: 'client_resolution',
    traceId,
    inboundDid,
    airtableRecordId: clientRecord.id,
    clientId: clientIdValue,
    businessName,
    hasPrimaryContactPhone: !!primaryContactPhone && primaryContactPhone.trim().length > 0,
    hasRefreshToken: !!refreshToken && refreshToken.trim().length > 0
  }));
}

function getNotifyFromNumber(clientFields) {
  const notifyFrom = normalizePhone(clientFields?.[FIELD.clients.notifyFrom] || '');
  return notifyFrom || TWILIO_FROM_NUMBER || null;
}

function getToolPayload(body) {
  const base = body && typeof body === 'object' ? body : {};
  const candidates = [
    ['arguments', base.arguments],
    ['function.arguments', base.function?.arguments],
    ['toolCall.function.arguments', base.toolCall?.function?.arguments],
    ['tool.function.arguments', base.tool?.function?.arguments],
    ['message.function.arguments', base.message?.function?.arguments],
    ['message.toolCall.function.arguments', base.message?.toolCall?.function?.arguments],
    ['message.tool.function.arguments', base.message?.tool?.function?.arguments]
  ];
  const match = candidates.find(([, value]) => value !== undefined);
  const args = match ? match[1] : null;
  if (!args) return base;
  const argsPath = match ? match[0] : null;
  console.log('tool payload arguments path:', match ? match[0] : 'none');
  if (typeof args === 'object' && !Array.isArray(args)) {
    return { ...base, ...args, __toolArgsPath: argsPath };
  }
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object') {
        return { ...base, ...parsed, __toolArgsPath: argsPath };
      }
    } catch (e) {
      console.warn('tool payload parse failed', { error: e?.message || String(e) });
    }
  }
  return base;
}

function logRefreshTokenShape(traceId, clientFields) {
  const refreshToken = clientFields[FIELD.clients.googleRefresh] || '';
  const tokenPresent = !!refreshToken && refreshToken.trim().length > 0;
  const tokenLength = tokenPresent ? refreshToken.length : 0;
  const tokenLooksGoogle = tokenPresent && (refreshToken.startsWith('1//') || refreshToken.length > 40);
  
  console.log(JSON.stringify({
    type: 'refresh_token_shape',
    traceId,
    tokenPresent,
    tokenLength,
    tokenMasked: tokenPresent ? '***' : '',
    tokenLooksGoogle
  }));
}

function logGoogleOAuthClientIdentity(traceId) {
  const googleClientId = GOOGLE_CLIENT_ID || '';
  const googleOAuthClientIdSuffix = googleClientId.length >= 6 ? googleClientId.substring(googleClientId.length - 6) : '';
  
  console.log(JSON.stringify({
    type: 'google_oauth_client_identity',
    traceId,
    googleOAuthClientIdSuffix,
    redirectUri: GOOGLE_REDIRECT_URI || ''
  }));
}

function logRequestStart(type, traceId, callId, clientRecordId, inboundDid) {
  console.log(JSON.stringify({
    type,
    traceId,
    callId: callId || null,
    clientRecordId: clientRecordId || null,
    inboundDid: inboundDid || null
  }));
}

function logGoogleError(traceId, clientRecord, error) {
  const f = clientRecord.fields;
  const clientIdValue = asStr(f[FIELD.clients.clientId]);
  const businessName = asStr(f[FIELD.clients.name]);
  const errorMessage = error?.message || '';
  const errorDescription = error?.response?.data?.error_description || '';
  const isInvalidGrant = errorMessage.toLowerCase().includes('invalid_grant') || 
                         errorDescription.toLowerCase().includes('invalid_grant');
  
  console.log(JSON.stringify({
    type: 'google_error',
    traceId,
    clientRecordId: clientRecord.id,
    clientId: clientIdValue,
    businessName,
    errorName: error?.name || '',
    errorMessage,
    errorResponseStatus: error?.response?.status || null,
    errorResponseError: error?.response?.data?.error || '',
    errorResponseErrorDescription: errorDescription,
    isInvalidGrant
  }));
}

function calendarForClient(clientFields, traceId = null) {
  const refresh = clientFields[FIELD.clients.googleRefresh];
  if (!refresh) throw new Error('Client not linked to Google (missing refresh token)');
  
  // Log Google OAuth client identity when constructing the client
  if (traceId) {
    logGoogleOAuthClientIdentity(traceId);
  }
  
  const oauth2 = makeOAuthClient();
  oauth2.setCredentials({ refresh_token: refresh });
  return google.calendar({ version: 'v3', auth: oauth2 });
}

/**
 * Calendar Reliability Layer - Single source of truth for all Google Calendar operations
 * Wraps calendar operations with error classification, Airtable status updates, and reauth handling
 * 
 * @param {Object} clientRecord - Full client record from Airtable (with .id and .fields)
 * @param {string} traceId - Trace ID for logging
 * @param {Function} operation - Async function that receives (gcal, calId) and returns result
 * @returns {Promise<Object>} - { ok: true, data: ... } or { ok: false, code: 'NEEDS_REAUTH'|'TEMP_UNAVAILABLE', message: ... }
 */
async function withGoogleCalendar(clientRecord, traceId, operation) {
  const f = clientRecord.fields;
  const clientRecordId = clientRecord.id;
  const calId = f[FIELD.clients.cal];
  
  if (!calId) {
    return { ok: false, code: 'TEMP_UNAVAILABLE', message: 'Calendar temporarily unavailable' };
  }
  
  try {
    // Log refresh token shape before operation
    logRefreshTokenShape(traceId, f);
    
    const gcal = calendarForClient(f, traceId);
    const result = await operation(gcal, calId);
    
    // Success - update status to CONNECTED if it was degraded
    const currentStatus = f[FIELD.clients.calendarStatus];
    if (currentStatus === 'DEGRADED') {
      try {
        await tblClients.update(clientRecordId, {
          [FIELD.clients.calendarStatus]: 'CONNECTED',
          [FIELD.clients.calendarLastError]: null,
          [FIELD.clients.calendarLastErrorAt]: null
        });
      } catch (updateErr) {
        console.error('withGoogleCalendar: failed to update status to CONNECTED', { traceId, clientRecordId, error: updateErr });
      }
    }
    
    return { ok: true, data: result };
    
  } catch (error) {
    const errorMessage = error?.message || '';
    const errorDescription = error?.response?.data?.error_description || '';
    const isInvalidGrant = errorMessage.toLowerCase().includes('invalid_grant') || 
                           errorDescription.toLowerCase().includes('invalid_grant') ||
                           errorDescription.toLowerCase().includes('expired or revoked');
    
    const now = new Date().toISOString();
    const errorCode = error?.response?.status || 'unknown';
    const shortErrorCode = isInvalidGrant ? 'invalid_grant' : 
                          (errorCode === 429 ? 'rate_limit' :
                          (errorCode >= 500 ? 'server_error' :
                          (errorCode >= 400 && errorCode < 500 ? 'client_error' : 'network_error')));
    
    if (isInvalidGrant) {
      // Auth-dead signal - needs reauth
      console.error('withGoogleCalendar: invalid_grant detected', { traceId, clientRecordId, errorCode });
      
      // Extract callId from traceId if present (format: trace-${callId}-${timestamp})
      let callId = null;
      if (traceId && traceId.startsWith('trace-')) {
        const parts = traceId.split('-');
        if (parts.length >= 3) {
          // trace-{callId}-{timestamp} format
          callId = parts.slice(1, -1).join('-'); // Everything between 'trace' and last part (timestamp)
        }
      }
      
      // Call dedicated handler
      await handleCalendarInvalidGrant(clientRecord, traceId, callId).catch(err => {
        console.error('withGoogleCalendar: handleCalendarInvalidGrant failed', { traceId, clientRecordId, error: err });
      });
      
      // Log structured error
      logGoogleError(traceId, clientRecord, error);
      
      return { ok: false, code: 'NEEDS_REAUTH', message: 'Calendar needs reconnect' };
      
    } else {
      // Temporary failure - mark as DEGRADED but don't block
      console.error('withGoogleCalendar: temporary failure', { traceId, clientRecordId, errorCode, shortErrorCode });
      
      try {
        await tblClients.update(clientRecordId, {
          [FIELD.clients.calendarStatus]: 'DEGRADED',
          [FIELD.clients.calendarLastError]: shortErrorCode,
          [FIELD.clients.calendarLastErrorAt]: now,
          [FIELD.clients.calendarLastTraceId]: traceId
        });
      } catch (updateErr) {
        console.error('withGoogleCalendar: failed to update DEGRADED status', { traceId, clientRecordId, error: updateErr });
      }
      
      // Log structured error
      logGoogleError(traceId, clientRecord, error);
      
      return { ok: false, code: 'TEMP_UNAVAILABLE', message: 'Calendar temporarily unavailable' };
    }
  }
}

/**
 * Handle invalid_grant error - generate reauth token and update Airtable
 */
async function handleCalendarInvalidGrant(clientRecord, traceId, callId = null) {
  const f = clientRecord.fields;
  const clientRecordId = clientRecord.id;
  const now = new Date().toISOString();
  
  // Check 24h rolling protection - don't spam if attempts exceeded
  const reauthAttempts = f[FIELD.clients.calendarReauthAttempts] || 0;
  const lastErrorAt = f[FIELD.clients.calendarLastErrorAt];
  
  // If last error was < 24h ago and attempts >= 3, skip generating new link
  if (lastErrorAt && reauthAttempts >= 3) {
    const hoursSinceLastError = (Date.now() - new Date(lastErrorAt).getTime()) / (1000 * 60 * 60);
    if (hoursSinceLastError < 24) {
      console.log('handleCalendarInvalidGrant: skipping - too many attempts in 24h', { 
        traceId, 
        clientRecordId, 
        reauthAttempts,
        hoursSinceLastError 
      });
      return;
    }
  }
  
  // Generate high-entropy random token
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  
  // Token expires in 15 minutes
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  
  // Build reauth URL - extract base URL from redirect URI
  let baseUrl = 'https://roof-ops.fly.dev'; // default fallback
  if (GOOGLE_REDIRECT_URI) {
    try {
      const url = new URL(GOOGLE_REDIRECT_URI);
      baseUrl = `${url.protocol}//${url.host}`;
    } catch (e) {
      console.warn('handleCalendarInvalidGrant: failed to parse GOOGLE_REDIRECT_URI', { error: e });
    }
  }
  if (process.env.BASE_URL) {
    baseUrl = process.env.BASE_URL;
  }
  const reauthUrl = `${baseUrl}/calendar/reauth?token=${rawToken}`;
  
  // Update Airtable
  const updateFields = {
    [FIELD.clients.calendarStatus]: 'NEEDS_REAUTH',
    [FIELD.clients.calendarLastError]: 'invalid_grant',
    [FIELD.clients.calendarLastErrorAt]: now,
    [FIELD.clients.calendarLastTraceId]: traceId,
    [FIELD.clients.calendarReauthTokenHash]: tokenHash,
    [FIELD.clients.calendarReauthExpiresAt]: expiresAt,
    [FIELD.clients.calendarReauthUsedAt]: null, // Clear if was set
    [FIELD.clients.calendarReauthAttempts]: reauthAttempts + 1
  };
  
  if (callId) {
    updateFields[FIELD.clients.calendarLastCallId] = callId;
  }
  
  try {
    await tblClients.update(clientRecordId, updateFields);
    console.log('handleCalendarInvalidGrant: Airtable updated', { traceId, clientRecordId });
  } catch (updateErr) {
    console.error('handleCalendarInvalidGrant: failed to update Airtable', { traceId, clientRecordId, error: updateErr });
    throw updateErr;
  }
  
  // Send notifications (best effort, don't block)
  sendCalendarReauthNotifications(clientRecord, reauthUrl, traceId).catch(err => {
    console.error('handleCalendarInvalidGrant: failed to send notifications', { traceId, clientRecordId, error: err });
  });
}

/**
 * Send notifications when calendar needs reauth
 * Sends to client owner phone and admin (if configured)
 */
async function sendCalendarReauthNotifications(clientRecord, reauthUrl, traceId) {
  const f = clientRecord.fields;
  const businessName = asStr(f[FIELD.clients.name]);
  const ownerPhone = f[FIELD.clients.primaryContact] || f[FIELD.clients.owner];
  const notifyOwnerEnabled = f[FIELD.clients.calendarNotifyOwnerEnabled];
  const notifyAdminEnabled = f[FIELD.clients.calendarNotifyAdminEnabled];
  
  // Get FROM number (Notify From or fallback)
  const fromNumber = getNotifyFromNumber(f);
  
  // Message to client owner
  const ownerMessage = `${businessName}: Your calendar connection needs to be reconnected. Please visit: ${reauthUrl}`;
  
  // Send to owner if enabled
  if (notifyOwnerEnabled && ownerPhone) {
    try {
      await sendSms(ownerPhone, ownerMessage, fromNumber);
      console.log('Calendar reauth notification sent to owner', { traceId, ownerPhone });
    } catch (err) {
      console.error('Failed to send reauth notification to owner', { traceId, ownerPhone, error: err });
    }
  }
  
  // Send to admin if enabled
  if (notifyAdminEnabled && process.env.ADMIN_NOTIFICATION_PHONE) {
    const adminMessage = `Calendar reauth needed: ${businessName} (${clientRecord.id}). Link: ${reauthUrl}`;
    try {
      await sendSms(process.env.ADMIN_NOTIFICATION_PHONE, adminMessage, fromNumber);
      console.log('Calendar reauth notification sent to admin', { traceId });
    } catch (err) {
      console.error('Failed to send reauth notification to admin', { traceId, error: err });
    }
  }
  
  // Also log for visibility
  console.log('Calendar reauth needed', { 
    traceId, 
    clientRecordId: clientRecord.id, 
    businessName, 
    reauthUrl 
  });
}

// ─────────────────────── Helpers ───────────────────────────
const TAXONOMY = ['Estimate/Inspection','Leak Repair','Full Replacement','Gutters/Downspouts','Emergency Tarp'];

// ----------------------------------------------------------
// In-memory map: Vapi callId -> { clientRecordId, toDid, fromNumber }
// ----------------------------------------------------------
const CALL_CONTEXT_TTL_MS = 60 * 60 * 1000; // 1 hour, just to avoid leaks

const callContext = new Map();

/**
 * Save context for a Vapi call.
 * callId is the UUID-ish string from msg.call.id.
 * Stores: clientRecordId (Airtable record ID), toDid, fromNumber
 */
function setCallContext(callId, ctx) {
  if (!callId) return;
  callContext.set(callId, {
    ...ctx,
    _ts: Date.now()
  });
}

async function getOrCreateLeadRecordId(callId, toDid, clientRecordId, clientSlug, callerPhone) {
  if (!callId || !clientRecordId) return null;

  const existingCtx = getCallContext(callId);
  if (existingCtx?.leadRecordId) return existingCtx.leadRecordId;

  const leadId = `${String(clientSlug || clientRecordId)}-${String(callId).slice(-8)}`;
  const normalizedCaller = normalizePhone(callerPhone || '');

  const fields = {
    [FIELD.leads.id]: leadId,
    [FIELD.leads.source]: normalizeLeadSource('call'),
    [FIELD.leads.status]: 'Pending',
    [FIELD.leads.priority]: 'NORMAL',
    [FIELD.leads.dataQuality]: 'Partial',
    [FIELD.leads.client]: [clientRecordId],
    [FIELD.leads.callId]: callId,
    [FIELD.leads.sourceDid]: toDid
  };
  if (normalizedCaller) {
    fields[FIELD.leads.caller] = normalizedCaller;
  }

  const created = await tblLeads.create(fields);
  const leadRecordId = created.id;

  setCallContext(callId, {
    ...(existingCtx || {}),
    leadRecordId
  });

  return leadRecordId;
}

/**
 * Read back context by callId.
 * Returns null if missing or expired.
 */
function getCallContext(callId) {
  if (!callId) return null;
  const entry = callContext.get(callId);
  if (!entry) return null;
  const age = Date.now() - entry._ts;
  if (age > CALL_CONTEXT_TTL_MS) {
    callContext.delete(callId);
    return null;
  }
  const { _ts, ...rest } = entry;
  return rest;
}


function sanitizeLeadPatch(patch) {
  const safe = {};
  const selectAllow = {
    [FIELD.leads.source]: ['CALL', 'SMS', 'WEB_WIDGET', 'MANUAL'],
    [FIELD.leads.status]: ['Pending', 'New', 'Confirmed', 'Cancelled', 'Reschedule', 'No Show', 'INFO', 'Locked', 'locked'],
    [FIELD.leads.priority]: ['NORMAL', 'URGENT', 'DANGER'],
    [FIELD.leads.dataQuality]: ['Partial', 'Complete']
  };

  Object.entries(patch || {}).forEach(([key, value]) => {
    if (value === undefined || value === null) return;
    if (typeof value === 'string' && value.trim() === '') return;
    if (Array.isArray(value) && value.length === 0) return;

    if (selectAllow[key]) {
      if (!selectAllow[key].includes(value)) return;
    }

    safe[key] = value;
  });

  return safe;
}

async function patchLeadFromKnownContext(callId, patch) {
  if (!callId) return null;
  const ctx = getCallContext(callId);
  if (!ctx?.leadRecordId) return null;

  const safePatch = sanitizeLeadPatch(patch);
  if (Object.keys(safePatch).length === 0) return ctx.leadRecordId;

  await tblLeads.update(ctx.leadRecordId, safePatch);
  return ctx.leadRecordId;
}

/**
 * Resolve client record for tool endpoints.
 * Priority order:
 * 1. If payload includes client_id (Airtable record id) → use it
 * 2. Else if payload includes call_id and exists in call-context map → use mapped clientRecordId
 * 3. Else if payload includes DID → resolve by DID
 * 4. Else return error
 */
async function resolveClientForTool(payload, traceId) {
  const p = payload || {};
  
  // Priority 1: Direct client_id in payload
  if (p.client_id) {
    try {
      const client = await tblClients.find(p.client_id);
      return { client, source: 'client_id' };
    } catch (err) {
      console.error('resolveClientForTool: client_id lookup failed', { client_id: p.client_id, traceId });
      throw new Error('client_not_found_by_id');
    }
  }
  
  // Priority 2: call_id → call context → clientRecordId
  const callId = p.call_id || p.callId || null;
  if (callId) {
    const ctx = getCallContext(callId);
    if (ctx && ctx.clientRecordId) {
      try {
        const client = await tblClients.find(ctx.clientRecordId);
        return { client, source: 'call_context', callId, toDid: ctx.toDid, fromNumber: ctx.fromNumber };
      } catch (err) {
        console.error('resolveClientForTool: clientRecordId from context lookup failed', { clientRecordId: ctx.clientRecordId, callId, traceId });
        // Fall through to next priority
      }
    }
  }
  
  // Priority 3: Resolve by DID
  const toDid = p.to_did || p.toDid || p.did || null;
  if (toDid) {
    try {
      const client = await findClientByDid(toDid);
      return { client, source: 'did', toDid };
    } catch (err) {
      console.error('resolveClientForTool: DID lookup failed', { toDid, traceId });
      throw new Error('client_not_found_by_did');
    }
  }
  
  // Priority 4: No resolution method available
  throw new Error('missing_call_context_to_resolve_client');
}

// ---- TIME HELPERS ----

// date string like "2025-12-09" for a given IANA time zone, e.g. "America/New_York"
function getTodayInTimeZone(tz) {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const parts = fmt.formatToParts(now);
  const year  = parts.find(p => p.type === 'year').value;
  const month = parts.find(p => p.type === 'month').value;
  const day   = parts.find(p => p.type === 'day').value;

  return `${year}-${month}-${day}`; // "YYYY-MM-DD"
}



/**
 * Shared scheduling brain - Internal implementation
 * This is the actual logic, called by findFirstAvailableSlotWithReliability
 */
async function _findFirstAvailableSlotImpl({
  gcal,
  calId,
  style = 'windows',
  preferredWindow = null,
  forDate = null,
  todayIso = null,
  timeZone = 'America/New_York',
  currentYear = null,
  maxDaysAhead = 7,
  minBufferMinutes = 120
}) {
  if (!gcal || !calId) {
    return { ok: false, error: 'missing_calendar_client_or_id' };
  }

  // We only support "windows" style for now
  const styleLower = String(style || '').toLowerCase();
  if (styleLower !== 'windows') {
    return { ok: false, error: 'unsupported_style' };
  }

  // Define the time windows in hours [startHour, endHour)
  const WINDOW_MAP = {
    '9-11': [9, 11], '9–11': [9, 11],
    '12-2': [12, 14], '12–2': [12, 14],
    '3-5': [15, 17], '3–5': [15, 17]
  };

  const DEFAULT_WINDOWS = ['9-11', '12-2', '3-5'];

  // If caller has a preferred window (e.g. "12-2"), try that first
  let pref = null;
  if (preferredWindow) {
    const norm = String(preferredWindow).replace('–', '-');
    pref = DEFAULT_WINDOWS.find(w => w === norm);
  }

  const windowsInOrder = pref
    ? [pref, ...DEFAULT_WINDOWS.filter(w => w !== pref)]
    : DEFAULT_WINDOWS.slice();

  // Get "now" as actual current Date/Time
  const now = new Date();

  // Parse today_iso from call context as canonical "today"
  let todayDate = null;
  if (todayIso && typeof todayIso === 'string') {
    try {
      const [y, m, d] = todayIso.split('-').map(Number);
      if (y && m && d) {
        // Local midnight for that date
        todayDate = new Date(y, m - 1, d, 0, 0, 0, 0);
      }
    } catch (e) {
      console.warn('findFirstAvailableSlot: bad todayIso', todayIso, e);
    }
  }

  // Fallback: if todayIso is missing/invalid, use current date at local midnight
  if (!todayDate) {
    const localNow = new Date();
    todayDate = new Date(localNow.getFullYear(), localNow.getMonth(), localNow.getDate(), 0, 0, 0, 0);
  }

  // Parse forDate safely (optional, untrusted hint)
  let forDateObj = null;
  const forDateStr = forDate ? String(forDate).trim() : '';
  if (forDateStr) {
    try {
      const [y, m, d] = forDateStr.split('-').map(Number);
      if (y && m && d) {
        forDateObj = new Date(y, m - 1, d, 0, 0, 0, 0);

        // Year sanity check
        if (currentYear && typeof currentYear === 'number') {
          const forYear = forDateObj.getFullYear();
          if (forYear < currentYear || forYear > currentYear + 1) {
            console.warn('findFirstAvailableSlot: forDate year out of range', forYear, currentYear);
            forDateObj = null; // Treat as invalid
          }
        }
      }
    } catch (e) {
      console.warn('findFirstAvailableSlot: bad forDate', forDate, e);
      forDateObj = null;
    }
  }

  // Decide the base date to search from
  let baseDate = todayDate;
  if (forDateObj) {
    // If forDate is before today, ignore it and use today
    if (forDateObj < todayDate) {
      console.warn('findFirstAvailableSlot: forDate is in the past, ignoring', forDateStr);
      baseDate = todayDate;
    } else {
      // forDate is today or in the future, use it
      baseDate = forDateObj;
    }
  }
  // If forDateObj is null (missing/empty/invalid), baseDate already = todayDate

  let chosen = null;

  // Search day by day from baseDate up to maxDaysAhead
  for (let dayOffset = 0; dayOffset <= maxDaysAhead && !chosen; dayOffset++) {
    for (const winLabel of windowsInOrder) {
      const key = winLabel.replace('–', '-');
      const pick = WINDOW_MAP[key];
      if (!pick) continue; // unknown label

      // Build start/end datetimes for this window on this day (local time)
      const start = new Date(baseDate);
      start.setDate(baseDate.getDate() + dayOffset);
      start.setHours(pick[0], 0, 0, 0);

      const end = new Date(start);
      end.setHours(pick[1], 0, 0, 0);

      // ALWAYS enforce global buffer for ALL candidate slots
      if (typeof minBufferMinutes === 'number' && minBufferMinutes > 0) {
        const minutesUntilStart = (start - now) / (1000 * 60);
        if (minutesUntilStart < minBufferMinutes) {
          continue; // Skip this slot, it's too soon
        }
      }

      // Never book in the past - double-check at date level
      const startDateOnly = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, 0, 0);
      if (startDateOnly < todayDate) {
        continue; // Skip this slot, it's in the past
      }

      const startISO = start.toISOString();
      const endISO = end.toISOString();

      // Ask Google Calendar if anything is busy in that window
      let fb;
      fb = await gcal.freebusy.query({
        requestBody: {
          timeMin: startISO,
          timeMax: endISO,
          items: [{ id: calId }]
        }
      });

      const busySlots = fb?.data?.calendars?.[calId]?.busy || [];
      if (busySlots.length === 0) {
        chosen = { window: winLabel, startISO, endISO, dayOffset };
        break;
      }
    }
  }

  if (!chosen) {
    return { ok: false, error: 'no_slots' };
  }

  // Final safety check: never return a slot in the past
  const finalStart = new Date(chosen.startISO);
  const finalStartDateOnly = new Date(finalStart.getFullYear(), finalStart.getMonth(), finalStart.getDate(), 0, 0, 0, 0);
  if (finalStartDateOnly < todayDate) {
    console.error('findFirstAvailableSlot: chosen slot is in the past, returning no_slots');
    return { ok: false, error: 'no_slots' };
  }

  // Make a nice human-readable day text like "Tuesday, December 9"
  const startDate = new Date(chosen.startISO);
  const dayText = startDate.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric'
  });
  const forDateIso = chosen.startISO.slice(0, 10); // YYYY-MM-DD

  // Calculate relative day label (today/tomorrow/weekday) based on America/New_York timezone
  let relativeDayLabel = '';
  const startDateOnly = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const todayDateOnlyForRelative = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate());
  const daysDiff = Math.round((startDateOnly - todayDateOnlyForRelative) / (1000 * 60 * 60 * 24));
  
  if (daysDiff === 0) {
    relativeDayLabel = 'today';
  } else if (daysDiff === 1) {
    relativeDayLabel = 'tomorrow';
  } else if (daysDiff === 2) {
    relativeDayLabel = 'the day after tomorrow';
  } else {
    // Use weekday name for dates further out
    relativeDayLabel = startDate.toLocaleDateString('en-US', { weekday: 'long' });
  }

  // Generate human-readable window label
  let windowLabel = '';
  switch (chosen.window) {
    case '9-11':
    case '9–11':
      windowLabel = 'between 9 and 11 in the morning';
      break;
    case '12-2':
    case '12–2':
      windowLabel = 'between 12 and 2 in the afternoon';
      break;
    case '3-5':
      windowLabel = 'between 3 and 5 in the afternoon';
      break;
    default:
      windowLabel = `between ${chosen.window}`;
  }

  // Generate spoken strings for assistant to use verbatim (no LLM date computation)
  // Format: "Monday, December 22" (no ordinals like "twenty second")
  const spokenDate = dayText; // Use day_text exactly as formatted
  
  // Format: "between 3 and 5 PM" (convert window_label to spoken format)
  let spokenWindow = '';
  if (windowLabel.includes('between 9 and 11 in the morning')) {
    spokenWindow = 'between 9 and 11 AM';
  } else if (windowLabel.includes('between 12 and 2 in the afternoon')) {
    spokenWindow = 'between 12 and 2 PM';
  } else if (windowLabel.includes('between 3 and 5 in the afternoon')) {
    spokenWindow = 'between 3 and 5 PM';
  } else {
    // Fallback: convert window_label format
    spokenWindow = windowLabel.replace(' in the morning', ' AM').replace(' in the afternoon', ' PM');
  }
  
  // Generate complete spoken confirmation sentence
  const spokenConfirmation = `Monday, December 22 between 3 and 5 PM`.replace('Monday, December 22', spokenDate).replace('between 3 and 5 PM', spokenWindow);

  return {
    ok: true,
    slot: {
      window: chosen.window,
      startISO: chosen.startISO,
      endISO: chosen.endISO,
      day_text: dayText,
      relative_day_label: relativeDayLabel,
      window_label: windowLabel,
      for_date: forDateIso,
      dayOffset: chosen.dayOffset ?? 0,
      // CRITICAL: Assistant must use these verbatim - never compute dates
      spoken_date: spokenDate,           // e.g. "Monday, December 22"
      spoken_window: spokenWindow,       // e.g. "between 3 and 5 PM"
      spoken_confirmation: spokenConfirmation // e.g. "Monday, December 22 between 3 and 5 PM"
    }
  };
}

/**
 * Shared scheduling brain - Public API (no reliability layer)
 * Used by voice/SMS flows that already have a calendar client.
 */
async function findFirstAvailableSlot({
  gcal,
  calId,
  style = 'windows',
  preferredWindow = null,
  forDate = null,
  todayIso = null,
  timeZone = 'America/New_York',
  currentYear = null,
  maxDaysAhead = 7,
  minBufferMinutes = 120
}) {
  return await _findFirstAvailableSlotImpl({
    gcal,
    calId,
    style,
    preferredWindow,
    forDate,
    todayIso,
    timeZone,
    currentYear,
    maxDaysAhead,
    minBufferMinutes
  });
}

/**
 * Shared scheduling brain - Public API with Calendar Reliability Layer
 * Wraps the internal implementation with withGoogleCalendar for error handling
 */
async function findFirstAvailableSlotWithReliability({
  clientRecord,
  traceId,
  style = 'windows',
  preferredWindow = null,
  forDate = null,
  todayIso = null,
  timeZone = 'America/New_York',
  currentYear = null,
  maxDaysAhead = 7,
  minBufferMinutes = 120
}) {
  const f = clientRecord.fields;
  const calId = f[FIELD.clients.cal];
  
  if (!calId) {
    return { ok: false, code: 'TEMP_UNAVAILABLE', message: 'Calendar temporarily unavailable' };
  }
  
  const result = await withGoogleCalendar(clientRecord, traceId, async (gcal, calId) => {
    return await _findFirstAvailableSlotImpl({
      gcal,
      calId,
      style,
      preferredWindow,
      forDate,
      todayIso,
      timeZone,
      currentYear,
      maxDaysAhead,
      minBufferMinutes
    });
  });
  
  // If reliability layer returned an error, pass it through
  if (!result.ok) {
    return result;
  }
  
  // If reliability layer succeeded, return the slot data
  return result.data;
}





function normalizeLeadSource(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'sms') return 'SMS';
  if (raw === 'web_widget' || raw === 'web-widget' || raw === 'web') return 'WEB_WIDGET';
  if (raw === 'manual') return 'MANUAL';
  return 'CALL';
}

/**
 * Detect urgency level from call description.
 * Returns { priority: "DANGER"|"URGENT"|null, jobType: string }.
 * 
 * DANGER: electrical involvement, ceiling sagging, physical danger
 * URGENT: active leak or water intrusion
 */
function detectUrgency(jobText = '', description = '', tags = []) {
  const combined = `${jobText} ${description} ${tags.join(' ')}`.toLowerCase();
  
  // DANGER indicators
  const dangerPatterns = [
    /\belectrical\b/,
    /\belectric\b/,
    /\bbreaker\b/,
    /\boutlet\b/,
    /\bceiling.*sag/i,
    /\bsagging.*ceiling/i,
    /\bcollapse.*risk/i,
    /\brisk.*collapse/i,
    /\bgas.*smell/i,
    /\bsmell.*gas/i,
    /\bphysical.*danger/i,
    /\bdanger/i,
    /\bunsafe/i,
    /\bfire/i,
    /\bspark/i,
    /\bsparks\b/,
    /\bsmoke/i
  ];
  
  for (const pattern of dangerPatterns) {
    if (pattern.test(combined)) {
      return { priority: 'DANGER', jobType: 'Emergency Safety Inspection' };
    }
  }
  
  // URGENT indicators (active leak/water)
  const urgentPatterns = [
    /\bleak\b/i,
    /\bleaking\b/i,
    /\bleaks\b/i,
    /\bactive.*leak/i,
    /\bleak.*active/i,
    /\bwater.*coming.*in/i,
    /\bwater.*intrusion/i,
    /\bwater.*inside/i,
    /\bcurrently.*leak/i,
    /\bleaking.*right.*now/i,
    /\bwater.*dripping/i,
    /\bwater.*running/i,
    /\bbucket.*out/i,
    /\bwater.*stain.*spread/i,
    /\broof.*leak/i,
    /\bleak.*roof/i,
    /\bdrip(ping)?\b/i
  ];
  
  for (const pattern of urgentPatterns) {
    if (pattern.test(combined)) {
      // Determine job type based on context
      let jobType = 'Leak Repair';
      if (combined.includes('tarp') || combined.includes('cover')) {
        jobType = 'Emergency Tarp';
      } else if (combined.includes('water') && (combined.includes('inside') || combined.includes('intrusion'))) {
        jobType = 'Water Intrusion Repair';
      }
      return { priority: 'URGENT', jobType };
    }
  }
  
  return { priority: null, jobType: null };
}

// ─────────────────────── Urgent Escalation Ladder ───────────────────────────
const URGENT_LADDER_OFFSETS_MIN = [0, 15, 45, 75];

function isIncidentAcked(fields) {
  return (
    fields?.[FIELD.leads.urgentIncidentStatus] === 'ACKED' ||
    Boolean(fields?.[FIELD.leads.urgentAckReceivedAt])
  );
}

function normalizeUrgentStep(value) {
  const step = Number(value);
  return Number.isFinite(step) ? step : null;
}

function buildSpokenConfirmationFromLead(leadFields, clientFields) {
  const endAt = leadFields?.[FIELD.leads.endAt];
  const slotWindow = leadFields?.[FIELD.leads.slot];
  if (!endAt || !slotWindow) return null;

  const clientTz =
    (clientFields?.[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) ||
    TZ;

  const localEnd = new Date(new Date(endAt).toLocaleString('en-US', { timeZone: clientTz }));
  if (Number.isNaN(localEnd.getTime())) return null;

  const dayText = localEnd.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric'
  });

  let spokenWindow = '';
  if (slotWindow === '9-11') spokenWindow = 'between 9 and 11 AM';
  else if (slotWindow === '12-2') spokenWindow = 'between 12 and 2 PM';
  else if (slotWindow === '3-5') spokenWindow = 'between 3 and 5 PM';
  else spokenWindow = slotWindow;

  return `${dayText} ${spokenWindow}`;
}

function buildUrgentAckToken({ leadId, callId, clientId }) {
  const seed = `${leadId || ''}:${callId || ''}:${clientId || ''}`;
  const hash = crypto.createHash('sha256').update(seed).digest('hex');
  const numeric = parseInt(hash.slice(0, 8), 16);
  const code = (numeric % 9000) + 1000;
  return String(code);
}

function formatAirtableDateTime(date, timeZone = TZ) {
  try {
    const safeTz = timeZone || TZ;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(date);
    const map = {};
    for (const { type, value } of parts) {
      if (type !== 'literal') map[type] = value;
    }
    const year = map.year;
    const month = map.month;
    const day = map.day;
    const hour = map.hour === '24' ? '00' : map.hour;
    const minute = map.minute;
    const second = map.second;

    const asUTC = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second)
    );
    const offsetMinutes = Math.round((asUTC - date.getTime()) / 60000);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const absMinutes = Math.abs(offsetMinutes);
    const offsetHours = String(Math.floor(absMinutes / 60)).padStart(2, '0');
    const offsetMins = String(absMinutes % 60).padStart(2, '0');

    return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offsetHours}:${offsetMins}`;
  } catch (e) {
    return date.toISOString();
  }
}

function buildUrgentSmsBody({
  priority,
  callerName,
  callerPhone,
  displayAddress,
  summary,
  bookedConfirmation,
  ackToken
}) {
  const reason = priority === 'DANGER' ? 'Emergency reported' : 'Active leak reported';
  const firstName = extractFirstName(callerName) || callerName || 'Caller';
  const phonePretty = callerPhone ? formatPhonePretty(callerPhone) : '';
  const whoLine = phonePretty ? `${firstName} ${phonePretty}` : firstName;
  const issueLine = summary ? `Issue: ${summary}` : 'Issue: (not provided)';

  const ackLine = ackToken
    ? `Reply 1 / OK / ACK to acknowledge. If multiple urgent, reply ${ackToken}.`
    : 'Reply 1 / OK / ACK to acknowledge.';
  const codeLine = ackToken ? `Incident ${ackToken}` : null;

  const lines = [
    `🚨 URGENT - ${reason}`,
    whoLine,
    displayAddress || 'Address: (not provided)',
    issueLine,
    bookedConfirmation ? `Booked: ${bookedConfirmation}` : 'Needs callback ASAP.',
    codeLine,
    ackLine
  ];

  return lines.filter(Boolean).join('\n');
}

function formatUrgentNotifiedPhones(phones) {
  return (phones || []).filter(Boolean).join(', ');
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendSmsWithRetry(to, body, fromNumber, options = {}, retryDelayMs = 1500) {
  const firstAttempt = await sendSms(to, body, fromNumber, options);
  if (firstAttempt?.success) {
    return { success: true, attempts: 1 };
  }

  await sleep(retryDelayMs);

  const secondAttempt = await sendSms(to, body, fromNumber, options);
  if (secondAttempt?.success) {
    return { success: true, attempts: 2 };
  }

  const error =
    secondAttempt?.error ||
    firstAttempt?.error ||
    'sms_send_failed';

  return {
    success: false,
    attempts: 2,
    error,
    errorData: secondAttempt?.errorData || firstAttempt?.errorData || null
  };
}

/**
 * Handle escalation: attempt booking, log to Airtable, send SMS, initialize tracking.
 * This is called after a lead is created or updated with urgency detected.
 */
async function handleEscalation({
  leadId,
  clientId,
  priority,
  callerName,
  callerPhone,
  serviceAddress,
  summary,
  bookedWindow = null,
  fromDid = null,
  callId = null
}) {
  try {
    // Load client config + lead state
    const clientRec = await tblClients.find(clientId);
    const clientFields = clientRec.fields;
    const clientTz =
      (clientFields?.[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) ||
      TZ;
    const leadRec = await tblLeads.find(leadId);
    const leadFields = leadRec.fields || {};

    if (isIncidentAcked(leadFields)) {
      return;
    }

    const existingStep = normalizeUrgentStep(leadFields[FIELD.leads.urgentLadderStep]);
    const alreadyStarted =
      Boolean(leadFields[FIELD.leads.urgentFirstSentAt]) ||
      existingStep !== null;

    if (alreadyStarted) {
      // Ensure incident stays marked as pending and priority is preserved
      await tblLeads.update(leadId, {
        [FIELD.leads.priority]: priority,
        [FIELD.leads.urgentIncidentStatus]: leadFields[FIELD.leads.urgentIncidentStatus] || 'PENDING'
      });
      return;
    }

    // Resolve contact phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
    const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
    const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
    const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
    const notifyFromNumber = getNotifyFromNumber(clientFields);

    // Determine which phone to use (strict fallback order)
    const targetPhone = firstToNotify || backupToNotify || afterHoursContact;

    // If no valid contact phone, set failure code and return
    if (!targetPhone) {
      console.error('handleEscalation: No valid owner notification phone found for client', {
        clientId,
        leadId,
        callId,
        firstToNotify: firstToNotify || 'MISSING',
        backupToNotify: backupToNotify || 'MISSING',
        afterHoursContact: afterHoursContact || 'MISSING'
      });

      await tblLeads.update(leadId, {
        [FIELD.leads.urgentIncidentStatus]: 'NO NOTIFY PHONE',
        [FIELD.leads.failureCode]: 'OWNER_NOTIFY_EMPTY',
        [FIELD.leads.priority]: priority
      });

      return;
    }

    // Determine FROM number for outbound SMS
    const fromNumber = getNotifyFromNumber(clientFields);

    // Build message with latest known details (support degraded message)
    const effectiveName = callerName || leadFields[FIELD.leads.name] || 'Unknown';
    const effectivePhone = callerPhone || leadFields[FIELD.leads.caller] || '';
    const effectiveAddress =
      serviceAddress ||
      leadFields[FIELD.leads.address] ||
      leadFields[FIELD.leads.addressRaw] ||
      '';
    const effectiveSummary =
      summary ||
      leadFields[FIELD.leads.desc] ||
      leadFields[FIELD.leads.job] ||
      'Roofing issue';

    const allowedStates = parseMulti(clientFields[FIELD.clients.allowedStates] || '');
    const singleAllowedState = getSingleAllowedState(allowedStates);

    const parsedAddr = parseAddress(effectiveAddress || '', '');
    const displayAddress = formatDisplayAddress(
      effectiveAddress || '',
      parsedAddr.city,
      parsedAddr.zip,
      singleAllowedState
    );

    const bookedConfirmation =
      bookedWindow || buildSpokenConfirmationFromLead(leadFields, clientFields);

    const existingAckToken = leadFields[FIELD.leads.urgentAckToken] || null;
    const ackToken = existingAckToken || buildUrgentAckToken({ leadId, callId, clientId });

    const smsBody = buildUrgentSmsBody({
      priority,
      callerName: effectiveName,
      callerPhone: effectivePhone,
      displayAddress,
      summary: effectiveSummary,
      bookedConfirmation,
      ackToken
    });

    const sendResult = await sendSmsWithRetry(targetPhone, smsBody, notifyFromNumber, { includeOptOut: false });
    const now = new Date();
    const firstSentAt = formatAirtableDateTime(now, clientTz);
    const nextSendAt = formatAirtableDateTime(
      new Date(now.getTime() + URGENT_LADDER_OFFSETS_MIN[1] * 60 * 1000),
      clientTz
    );

    const updateFields = {
      [FIELD.leads.priority]: priority,
      [FIELD.leads.urgentFirstSentAt]: firstSentAt,
      [FIELD.leads.urgentLastSentAt]: firstSentAt,
      [FIELD.leads.urgentNextSendAt]: nextSendAt,
      [FIELD.leads.urgentLadderStep]: 0,
      [FIELD.leads.urgentIncidentStatus]: 'PENDING',
      [FIELD.leads.urgentNotifiedPhones]: formatUrgentNotifiedPhones([targetPhone]),
      [FIELD.leads.urgentAckToken]: ackToken
    };

    if (!sendResult.success) {
      updateFields[FIELD.leads.urgentLastError] = `step0 send failed: ${sendResult.error}`;
    }

    try {
      await tblLeads.update(leadId, updateFields);
    } catch (e) {
      const message = String(e?.message || '');
      if (message.includes('computed')) {
        const fallbackFields = { ...updateFields };
        delete fallbackFields[FIELD.leads.urgentFirstSentAt];
        delete fallbackFields[FIELD.leads.urgentLastSentAt];
        delete fallbackFields[FIELD.leads.urgentNextSendAt];
        await tblLeads.update(leadId, fallbackFields);
      } else {
        throw e;
      }
    }

    console.log('handleEscalation: Owner contact resolved and SMS sent', {
      leadId,
      callId,
      clientId,
      priority,
      targetPhone,
      usedFirstToNotify: !!firstToNotify,
      usedBackupToNotify: !firstToNotify && !!backupToNotify,
      usedAfterHours: !firstToNotify && !backupToNotify && !!afterHoursContact
    });

    console.log('handleEscalation: Lead updated with escalation state', {
      leadId,
      callId,
      priority,
      urgentFirstSentAt: firstSentAt
    });
  } catch (e) {
    console.error('handleEscalation error:', e, { leadId, clientId, callId });
    // Fail safely - don't throw, just log
  }
}

/**
 * Process ACK reply from owner.
 * Updates lead record to mark as ACKED and stops escalation.
 */
async function processAckReply(phone, leadId) {
  try {
    const lead = await tblLeads.find(leadId);
    const clientId = lead?.fields?.[FIELD.leads.client]?.[0] || null;
    let clientTz = TZ;
    if (clientId) {
      const clientRec = await tblClients.find(clientId);
      const clientFields = clientRec.fields;
      clientTz =
        (clientFields?.[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) ||
        TZ;
    }
    const now = formatAirtableDateTime(new Date(), clientTz);
    const updateFields = {
      [FIELD.leads.urgentAckReceivedAt]: now,
      [FIELD.leads.urgentIncidentStatus]: 'ACKED',
      [FIELD.leads.urgentNextSendAt]: null
    };
    
    await tblLeads.update(leadId, updateFields);
    
    // Get lead to log call ID
    const callId = lead.fields[FIELD.leads.callId] || null;
    
    console.log('processAckReply: ACK received and lead updated', {
      leadId,
      callId,
      phone,
      urgentAckReceivedAt: now,
      urgentIncidentStatus: 'ACKED'
    });
  } catch (e) {
    console.error('processAckReply error:', e, { leadId, phone });
  }
}

/**
 * Check and process escalation reminders.
 * This should be called periodically (e.g., via cron or scheduled job).
 * Finds leads with PENDING ack status that need reminders.
 */
async function processEscalationReminders() {
  try {
    const now = new Date();
    const formula = `AND({${FIELD.leads.urgentIncidentStatus}}='PENDING', OR({${FIELD.leads.priority}}='URGENT', {${FIELD.leads.priority}}='DANGER'), IS_BEFORE({${FIELD.leads.urgentNextSendAt}}, NOW()))`;

    const pendingLeads = await tblLeads
      .select({
        filterByFormula: formula,
        maxRecords: 100
      })
      .all();

    for (const lead of pendingLeads) {
      try {
        const fields = lead.fields;

        if (isIncidentAcked(fields)) {
          continue;
        }

        const clientId = fields[FIELD.leads.client];
        if (!clientId || !Array.isArray(clientId) || clientId.length === 0) continue;

        const clientRec = await tblClients.find(clientId[0]);
        const clientFields = clientRec.fields;

        const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
        const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
        const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
        const notifyFromNumber = getNotifyFromNumber(clientFields);
        const urgentEnableRing = Boolean(clientFields[FIELD.clients.urgentEnableRing]);

        const currentStep = normalizeUrgentStep(fields[FIELD.leads.urgentLadderStep]) ?? 0;
        const nextStep = currentStep + 1;

        if (nextStep >= URGENT_LADDER_OFFSETS_MIN.length) {
          await tblLeads.update(lead.id, {
            [FIELD.leads.urgentIncidentStatus]: 'EXPIRED',
            [FIELD.leads.urgentNextSendAt]: null
          });
          continue;
        }

        const recipients = [];
        if (nextStep < 2) {
          const primary = firstToNotify || backupToNotify || afterHoursContact;
          if (primary) recipients.push(primary);
        } else {
          if (firstToNotify) recipients.push(firstToNotify);
          if (backupToNotify) recipients.push(backupToNotify);
          if (!firstToNotify && !backupToNotify && afterHoursContact) recipients.push(afterHoursContact);
        }

        const uniqueRecipients = [...new Set(recipients.filter(Boolean))];
        if (!uniqueRecipients.length) {
          await tblLeads.update(lead.id, {
            [FIELD.leads.urgentIncidentStatus]: 'NO NOTIFY PHONE',
            [FIELD.leads.failureCode]: 'OWNER_NOTIFY_EMPTY'
          });
          continue;
        }

        const effectiveName = fields[FIELD.leads.name] || 'Unknown';
        const effectivePhone = fields[FIELD.leads.caller] || '';
        const effectiveAddress =
          fields[FIELD.leads.address] ||
          fields[FIELD.leads.addressRaw] ||
          '';
        const summary = fields[FIELD.leads.desc] || fields[FIELD.leads.job] || 'Roofing issue';
        const priority = fields[FIELD.leads.priority] || 'URGENT';
        const callId = fields[FIELD.leads.callId] || null;
        const ackToken =
          fields[FIELD.leads.urgentAckToken] ||
          buildUrgentAckToken({ leadId: lead.id, callId, clientId: client.id });

        const allowedStates = parseMulti(clientFields[FIELD.clients.allowedStates] || '');
        const singleAllowedState = getSingleAllowedState(allowedStates);
        const parsedAddr = parseAddress(effectiveAddress || '', '');
        const displayAddress = formatDisplayAddress(
          effectiveAddress || '',
          parsedAddr.city,
          parsedAddr.zip,
          singleAllowedState
        );

        const bookedConfirmation = buildSpokenConfirmationFromLead(fields, clientFields);

        const reminderBody = buildUrgentSmsBody({
          priority,
          callerName: effectiveName,
          callerPhone: effectivePhone,
          displayAddress,
          summary,
          bookedConfirmation,
          ackToken
        });

        const errors = [];
        for (const recipient of uniqueRecipients) {
          const sendResult = await sendSmsWithRetry(recipient, reminderBody, notifyFromNumber, { includeOptOut: false });
          if (!sendResult.success) {
            errors.push(`step${nextStep} ${recipient}: ${sendResult.error}`);
          }
        }

        if (nextStep === 1 && urgentEnableRing && firstToNotify) {
          const baseUrl = process.env.BASE_URL || 'https://roof-ops.fly.dev';
          await makeUrgentRingCall(firstToNotify, notifyFromNumber, baseUrl);
        }

        const clientTz =
          (clientFields?.[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) ||
          TZ;
        const nowIso = formatAirtableDateTime(now, clientTz);
        const firstSentAtRaw = fields[FIELD.leads.urgentFirstSentAt];
        const baseTime = firstSentAtRaw ? new Date(firstSentAtRaw) : now;
        const nextSendAt =
          nextStep + 1 < URGENT_LADDER_OFFSETS_MIN.length
            ? new Date(
                baseTime.getTime() +
                  URGENT_LADDER_OFFSETS_MIN[nextStep + 1] * 60 * 1000
              )
            : null;
        const nextSendAtIso = nextSendAt ? formatAirtableDateTime(nextSendAt, clientTz) : null;

        const updateFields = {
          [FIELD.leads.urgentLastSentAt]: nowIso,
          [FIELD.leads.urgentLadderStep]: nextStep,
          [FIELD.leads.urgentNextSendAt]: nextSendAtIso,
          [FIELD.leads.urgentNotifiedPhones]: formatUrgentNotifiedPhones(uniqueRecipients),
          [FIELD.leads.urgentAckToken]: ackToken
        };

        if (errors.length) {
          updateFields[FIELD.leads.urgentLastError] = errors.join(' | ');
        }

        if (nextStep === URGENT_LADDER_OFFSETS_MIN.length - 1) {
          updateFields[FIELD.leads.urgentIncidentStatus] = 'EXPIRED';
          updateFields[FIELD.leads.urgentNextSendAt] = null;
        }

        await tblLeads.update(lead.id, updateFields);

        console.log('processEscalationReminders: Reminder sent', {
          leadId: lead.id,
          callId,
          step: nextStep,
          recipients: uniqueRecipients
        });
      } catch (e) {
        console.error(`Error processing reminder for lead ${lead.id}:`, e);
      }
    }
  } catch (e) {
    console.error('processEscalationReminders error:', e);
  }
}

/**
 * Make a single ring attempt to owner phone (Urgent Enable Ring feature).
 * This is a brief call that rings once and hangs up.
 */
async function makeUrgentRingCall(toPhone, fromNumber, baseUrl = null) {
  try {
    if (!toPhone) return;
    
    const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
    
    // Use fromNumber if provided, otherwise use TWILIO_FROM_NUMBER
    const from = fromNumber || TWILIO_FROM_NUMBER;
    
    // Construct callback URL - use baseUrl if provided, otherwise construct from env
    const callbackUrl = baseUrl 
      ? `${baseUrl}/urgent-ring-handler`
      : process.env.BASE_URL 
        ? `${process.env.BASE_URL}/urgent-ring-handler`
        : `https://roof-ops.fly.dev/urgent-ring-handler`; // fallback
    
    // Create a brief call that rings once
    // We'll use Twilio's API to initiate a call with a very short timeout
    const call = await client.calls.create({
      to: toPhone,
      from: from,
      url: callbackUrl,
      timeout: 5, // Very short timeout - just one ring
      statusCallbackEvent: ['completed']
    });
    
    console.log(`Urgent ring call initiated: ${call.sid} to ${toPhone}`);
  } catch (e) {
    console.error('makeUrgentRingCall error:', e);
    // Fail silently - this is optional behavior
  }
}


async function findClientByDid(did) {
  const formula = `OR({${FIELD.clients.dids}}='${did}', FIND('${did}', {${FIELD.clients.dids}})>0)`;
  const recs = await tblClients.select({ filterByFormula: formula, maxRecords: 1 }).all();
  if (!recs.length) throw new Error(`Unknown DID ${did}`);
  const rec = recs[0];
  return { id: rec.id, fields: rec.fields };
}

function renderPrompt(client) {
  const f = client.fields;
  const name = f[FIELD.clients.name];
  const voice = f[FIELD.clients.voice] || 'friendly, concise';
  const zips = parseMulti(f[FIELD.clients.zips]).join(', ');
  const windows = parseMulti(f[FIELD.clients.windows]).join(', ') || '9–11, 12–2, 3–5';

  return [
    `You are the receptionist for ${name}. Speak ${voice}.`,
    `Collect caller name, mobile number, service address, and job type; confirm numbers/addresses back.`,
    `Service ZIPs: ${zips}.`,
    `Booking style: ${f[FIELD.clients.style] || 'Windows'}; offer windows: ${windows}. Use instant booking.`,
    `When caller chooses a window/time, call the tool 'book_slot' and then confirm aloud.`,
    `After booking, text the owner at ${f[FIELD.clients.owner]} and also text the caller with details.`,
    `Classify the job into one of: ${TAXONOMY.join(', ')}. If unsure, choose "Estimate/Inspection".`,
    `Also produce 3–6 short tags (single words).`,
    `Be brief. If asked about price, say estimates are confirmed on-site.`
  ].join(' ');
}

function isTemplateValue(value) {
  if (!value || typeof value !== 'string') return false;
  // Catch things like "{{client_id}}", "{{to_did}}", etc.
  return value.includes('{{') || value.includes('}}');
}

// IMPORTANT: Vapi ignores top-level variableValues. They MUST be inside assistantOverrides. Do not refactor this shape.
function buildVapiAssistantResponse(assistantId, variableValues) {
  return {
    assistantId,
    assistantOverrides: {
      variableValues
    }
  };
}


/**
 * Generate customer confirmation SMS template with reschedule hint.
 * 
 * @param {string} businessName - Business name (e.g., "Braveheart Roofing")
 * @param {string} dayText - Human-readable day (e.g., "Tuesday, December 9")
 * @param {string} windowFormatted - Formatted window (e.g., "9–11 AM", "12–2 PM", "3–5 PM")
 * @param {boolean} isReschedule - Whether this is a reschedule (true) or new booking (false)
 * @returns {string} Complete SMS message with reschedule instructions
 */
function formatCustomerConfirmationSms(
  businessName,
  dayText,
  windowFormatted,
  isReschedule = false,
  hoursUntilStart = null,
  callCutoffHours = 36,
  rescheduleCutoffHours = 24
) {
  const bookingText = isReschedule
    ? `${businessName}: Your booking has been updated. ${dayText} between ${windowFormatted}.`
    : `${businessName}: You're booked for ${dayText} between ${windowFormatted}.`;
  
  let rescheduleHint = `If you need to reschedule, reply R to this text at least ${rescheduleCutoffHours} hours before your window. Within ${rescheduleCutoffHours} hours, please call this number instead.`;
  if (typeof hoursUntilStart === 'number' && hoursUntilStart <= callCutoffHours) {
    rescheduleHint = `Because your appointment is within ${callCutoffHours} hours, please call this number to reschedule.`;
  }
  
  return `${bookingText} ${rescheduleHint}\nReply STOP to opt out.`;
}

/**
 * Send SMS via Twilio with error handling for invalid phone numbers (21211)
 * Returns { success: boolean, error?: string, errorCode?: number }
 */
async function sendSms(to, body, fromNumber, options = {}) {
  const { includeOptOut = true } = options || {};
  console.log('sendSms called with:', { to, body, fromNumber, includeOptOut });

  if (!to) {
    console.log('sendSms: no "to" provided, skipping Twilio call');
    return { success: false, error: 'no_to_number' };
  }

  // Validate E.164 format
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) {
    console.error('sendSms: invalid phone number format', { to });
    return { success: false, error: 'invalid_phone_format', originalTo: to };
  }

  // Check if "Reply STOP to opt out." is already in the body
  const stopOptOut = '\nReply STOP to opt out.';
  const bodyWithOptOut = includeOptOut
    ? (body.includes(stopOptOut) ? body : `${body}${stopOptOut}`)
    : body;

  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const params = new URLSearchParams({
    To: normalizedTo,
    Body: bodyWithOptOut
  });

  // Priority:
  // 1) explicit fromNumber passed in (per-client DID)
  // 2) Messaging Service SID if configured
  // 3) fallback TWILIO_FROM_NUMBER from .env
  if (fromNumber) {
    params.append('From', fromNumber);
  } else if (TWILIO_MESSAGING_SERVICE_SID) {
    params.append('MessagingServiceSid', TWILIO_MESSAGING_SERVICE_SID);
  } else {
    params.append('From', TWILIO_FROM_NUMBER);
  }

  const resp = await fetch(url, {
    method: 'POST',
    body: params,
    headers: {
      Authorization:
        'Basic ' +
        Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')
    }
  });

  const txt = await resp.text();
  console.log('Twilio SMS response:', resp.status, txt);

  if (!resp.ok) {
    let errorData;
    try {
      errorData = JSON.parse(txt);
    } catch (e) {
      errorData = { message: txt };
    }
    
    // Check for Twilio error code 21211 (Invalid 'To' Phone Number)
    if (errorData.code === 21211 || resp.status === 400) {
      console.error('SMS failed: Invalid phone number (21211)', { to, normalizedTo, errorData });
      return { success: false, error: 'invalid_to_number', errorCode: 21211, originalTo: to, normalizedTo };
    }
    
    console.error('SMS failed:', txt);
    return { success: false, error: 'sms_send_failed', errorData };
  }
  
  return { success: true };
}

/**
 * Find or create a Lead by phone number.
 * Returns { lead, created: boolean }
 */
async function findOrCreateLead(phone, clientId, additionalFields = {}) {
  if (!phone) throw new Error('Phone number required');
  
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) throw new Error('Invalid phone number');

  try {
    // Try to find existing lead
    const formula = `{${FIELD.leads.caller}}='${normalizedPhone}'`;
    const existing = await tblLeads.select({
      filterByFormula: formula,
      maxRecords: 1,
      sort: [{ field: FIELD.leads.createdAt, direction: 'desc' }]
    }).all();

    if (existing.length > 0) {
      return { lead: existing[0], created: false };
    }

    // Create new lead
    const fields = {
      [FIELD.leads.id]: `lead_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      [FIELD.leads.client]: [clientId],
      [FIELD.leads.caller]: normalizedPhone,
      [FIELD.leads.status]: 'pending',
      ...additionalFields
    };

    const created = await tblLeads.create(fields);
    return { lead: created, created: true };
  } catch (e) {
    console.error('findOrCreateLead error:', e);
    throw e;
  }
}

/**
 * Find upcoming locked appointment for a lead.
 * Returns appointment record or null.
 * Business rule: Each lead can have at most one upcoming appointment where status='Booked' and startAt > now.
 */
async function findUpcomingAppointmentForLead(leadId) {
  if (!leadId) return null;

  try {
    const now = new Date().toISOString();
    const formula = `AND({${FIELD.leads.id}}='${leadId}', {${FIELD.leads.status}}='locked', {${FIELD.leads.startAt}}>'${now}')`;
    
    const records = await tblLeads.select({
      filterByFormula: formula,
      maxRecords: 1
    }).all();

    if (records.length === 0) return null;
    return records[0];
  } catch (e) {
    console.error('findUpcomingAppointmentForLead error:', e);
    return null;
  }
}

/**
 * Find upcoming appointment for a phone number (legacy helper, uses new model).
 * Returns { appointment, event, hoursUntilStart } or null if not found.
 */
async function findUpcomingAppointment(phone) {
  if (!phone) return null;

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return null;

  try {
    // Find leads with this phone number and status "locked" (booked appointments)
    const now = new Date().toISOString();
    const formula = `AND({${FIELD.leads.caller}}='${normalizedPhone}', {${FIELD.leads.status}}='Booked', {${FIELD.leads.startAt}}>'${now}')`;
    const records = await tblLeads.select({ 
      filterByFormula: formula,
      maxRecords: 1,
      sort: [{ field: FIELD.leads.startAt, direction: 'asc' }] // Get earliest upcoming
    }).all();

    if (!records.length) return null;

    const appointment = records[0];
    const startAt = appointment.fields[FIELD.leads.startAt];
    if (!startAt) return null;

    const startDate = new Date(startAt);
    const nowDate = new Date();
    if (startDate <= nowDate) return null;

    const hoursUntilStart = (startDate - nowDate) / (1000 * 60 * 60);

    // Get event from Google Calendar if eventId exists
    let event = null;
    const eventId = appointment.fields[FIELD.leads.gcalEventId] || appointment.fields[FIELD.leads.id];
    if (eventId && !eventId.startsWith('sms_') && !eventId.startsWith('lead_') && !eventId.startsWith('debug_')) {
      try {
        const clientId = appointment.fields[FIELD.leads.client];
        if (clientId && Array.isArray(clientId) && clientId.length > 0) {
          const clientRec = await tblClients.find(clientId[0]);
          const clientFields = clientRec.fields;
          const calId = clientFields[FIELD.clients.cal];
          if (calId) {
            const gcal = calendarForClient(clientFields);
            const eventData = await gcal.events.get({
              calendarId: calId,
              eventId: eventId
            });
            event = eventData.data;
          }
        }
      } catch (e) {
        console.warn('Error fetching event for appointment lookup:', e.message);
      }
    }

    return {
      appointment,
      event,
      hoursUntilStart
    };
  } catch (e) {
    console.error('findUpcomingAppointment error:', e);
    return null;
  }
}

// Require shared secret on tool routes
function requireSecret(req, res, next) {
  const headerSecret = req.get('x-app-secret');
  const auth = req.get('authorization') || '';

  // Prefer x-app-secret, otherwise fall back to Bearer token
  let token = headerSecret;
  if (!token && auth.toLowerCase().startsWith('bearer ')) {
    token = auth.slice(7).trim(); // strip "Bearer "
  }

  if (token !== APP_SECRET) {
    return res.status(401).json({ ok: false, error: 'bad secret' });
  }

  next();
}

// === TIME / DATE HELPERS ===

// Get local time parts in a specific timezone without pulling in an extra library
function getLocalParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = fmt.formatToParts(date);
  const lookup = Object.fromEntries(parts.map(p => [p.type, p.value]));

  return {
    year: Number(lookup.year),
    month: Number(lookup.month),
    day: Number(lookup.day),
    hour: Number(lookup.hour),
    minute: Number(lookup.minute),
  };
}

// Format YYYY-MM-DD from local parts
function toISODate({ year, month, day }) {
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return `${year}-${mm}-${dd}`;
}

// Add days to a YYYY-MM-DD string in a given timezone
function addDaysISO(baseISO, days, timeZone) {
  const [y, m, d] = baseISO.split("-").map(Number);
  // Build a Date in that TZ's local midnight by pretending it's UTC – for +1 day
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  const local = getLocalParts(dt, timeZone);
  return toISODate(local);
}

/**
 * Decide which calendar date we should actually search/book on.
 *
 * Rules:
 * - If forDate is provided, start from that.
 * - If forDate is empty, start from "today" in the business timezone.
 * - Enforce a 2-hour buffer to the window start.
 *   - Example: for a 9–11 window, calling after ~7:00 means "tomorrow morning."
 */
function resolveBaseDate({
  forDate,          // string like "2025-12-11" or "" / null
  requestedWindow,  // "earliest" | "9-11" | "12-2" | "3-5"
  timeZone = "America/New_York",
  minBufferMinutes = 120,
}) {
  const now = new Date();
  const nowLocal = getLocalParts(now, timeZone);

  // Today in local ISO
  const todayISO = toISODate(nowLocal);

  // Start from explicit forDate if present, otherwise today
  let baseISO = (forDate && forDate.trim()) ? forDate.trim() : todayISO;

  // If the date is not today, we don't mess with it (user explicitly picked it)
  if (baseISO !== todayISO) {
    return baseISO;
  }

  // Map your windows -> starting hour (local)
  let startHour;
  switch (requestedWindow) {
    case "9-11":
      startHour = 9;
      break;
    case "12-2":
      startHour = 12;
      break;
    case "3-5":
      startHour = 15;
      break;
    case "earliest":
    default:
      // "earliest" = pretend the earliest possible is 9am.
      // The actual check_availability logic will walk 9-11, 12-2, 3-5 in order.
      startHour = 9;
      break;
  }

  const nowMinutes = nowLocal.hour * 60 + nowLocal.minute;
  const windowStartMinutes = startHour * 60;

  // 2-hour buffer: if (now + 2h) is after the window start, bump to tomorrow
  // NOTE: strict > so that exactly at 7:00 you can still book 9–11.
  if (nowMinutes + minBufferMinutes > windowStartMinutes) {
    baseISO = addDaysISO(baseISO, 1, timeZone);
  }

  return baseISO;
}


// ───────────────────────── Routes ───────────────────────────
registerVoiceRoutes(app, {
  Twiml,
  findClientByDid,
  getNotifyFromNumber,
  sendSms,
  findUpcomingAppointment,
  calendarForClient,
  findFirstAvailableSlot,
  formatCustomerConfirmationSms,
  processAckReply,
  normalizePhone,
  asStr,
  joinCsv,
  parseMulti,
  FIELD,
  TAXONOMY,
  tblClients,
  tblLeads,
  TZ,
  PORT,
  APP_SECRET,
  TWILIO_FROM_NUMBER,
  TEXT_RESCHEDULE_CUTOFF_HOURS
});

registerVapiRoutes(app, {
  generateTraceId,
  logRequestStart,
  findClientByDid,
  logClientResolution,
  getOrCreateLeadRecordId,
  setCallContext,
  buildVapiAssistantResponse,
  normalizePhone,
  asStr,
  joinCsv,
  parseMulti,
  FIELD,
  TAXONOMY
});

registerOAuthRoutes(app, {
  tblClients,
  FIELD,
  makeOAuthClient,
  randomSecureString,
  calendarForClient
});

registerToolRoutes(app, {
  requireSecret,
  getToolPayload,
  getCallContext,
  generateTraceId,
  logRequestStart,
  logClientResolution,
  logGoogleError,
  findClientByDid,
  tblClients,
  tblLeads,
  sendSms,
  getNotifyFromNumber,
  normalizePhone,
  normalizeJob,
  normalizeLeadSource,
  buildFullAddress,
  buildValidationAddressLine,
  validateAddressWithGoogle,
  parseMulti,
  getSingleAllowedState,
  parseAddress,
  formatDisplayAddress,
  extractFirstName,
  formatPhonePretty,
  detectUrgency,
  handleEscalation,
  patchLeadFromKnownContext,
  findFirstAvailableSlot,
  findFirstAvailableSlotWithReliability,
  findUpcomingAppointmentForLead,
  findOrCreateLead,
  setCallContext,
  calendarForClient,
  withGoogleCalendar,
  formatCustomerConfirmationSms,
  asStr,
  FIELD,
  TZ,
  PORT,
  APP_SECRET,
  VOICE_HARD_CUTOFF_HOURS
});

registerOpsRoutes(app, {
  tblLeads,
  FIELD,
  processEscalationReminders,
  requireSecret,
  Twiml
});

// ─────────────────────── Escalation Cron (5 min) ────────────────────────────
const ESCALATION_CRON_ENABLED = String(process.env.ESCALATION_CRON_ENABLED || 'true').toLowerCase() !== 'false';
const ESCALATION_CRON_INTERVAL_MS = Number(process.env.ESCALATION_CRON_INTERVAL_MS || 60 * 1000);
let escalationCronInFlight = false;

async function runEscalationCronTick() {
  if (escalationCronInFlight) return;
  escalationCronInFlight = true;
  try {
    await processEscalationReminders();
  } catch (e) {
    console.error('Escalation cron tick error:', e);
  } finally {
    escalationCronInFlight = false;
  }
}

if (ESCALATION_CRON_ENABLED) {
  setTimeout(() => {
    runEscalationCronTick();
    setInterval(runEscalationCronTick, ESCALATION_CRON_INTERVAL_MS);
  }, 15000);
}

app.listen(PORT, () => console.log(`Server listening on :${PORT}`));

