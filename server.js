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
import Airtable from 'airtable';
import { google } from 'googleapis';
import crypto from 'crypto';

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

// ───────────────────── Airtable: tables ──────────────────
const base = new Airtable({ apiKey: AIRTABLE_API_KEY }).base(AIRTABLE_BASE_ID);
const tblClients = base('Clients');
const tblLeads   = base('Leads Ledger');
// Note: Appointments and LeadNotes will be stored in Leads Ledger with status-based filtering
// In a future migration, these could be separate tables

// Safe string helper so we don't explode on undefined/null
const asStr = (value) => {
  if (value === undefined || value === null) return '';
  return String(value);
};

// Turn arrays / values into a clean comma-separated string
const joinCsv = (value) => {
  if (value === undefined || value === null) return '';

  if (Array.isArray(value)) {
    return value
      .map(v => v === undefined || v === null ? '' : String(v).trim())
      .filter(v => v.length > 0)
      .join(', ');
  }

  // If it's not an array, just stringify it
  return String(value);
};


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
    defaultState:    'Default State',
    onboarding:      'Onboarding Form Link',
    notes:           'Notes',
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
    desc:        'Notes',
    tags:        'Tags (AI Keywords)',
    urgentFirstSentAt: 'Urgent First Sent At',
    urgentReminderSent: 'Urgent Reminder Sent (Y/N)',
    urgentReminderAttempts: 'Urgent Reminder Attempts',
    urgentAckReceived: 'Urgent Ack Received (Y/N)',
    urgentAckReceivedAt: 'Urgent Ack Received At',
    ownerAckStatus: 'Owner Ack Status',
    transcript:  'Transcript',
    recording:   'Recording URL',
    // Additional fields
    createdAt:   'Created At',
    endAt:       'End At',
    rescheduleCount: 'Reschedule Count',
    updatedAt:   'Updated At',
    roof_age_text: 'Roof Age',
    urgentReminderSentAt: 'Urgent Reminder Sent At'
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

function logRefreshTokenShape(traceId, clientFields) {
  const refreshToken = clientFields[FIELD.clients.googleRefresh] || '';
  const tokenPresent = !!refreshToken && refreshToken.trim().length > 0;
  const tokenLength = tokenPresent ? refreshToken.length : 0;
  const tokenPrefix = tokenPresent && refreshToken.length >= 6 ? refreshToken.substring(0, 6) : '';
  const tokenSuffix = tokenPresent && refreshToken.length >= 6 ? refreshToken.substring(refreshToken.length - 6) : '';
  const tokenLooksGoogle = tokenPresent && (refreshToken.startsWith('1//') || refreshToken.length > 40);
  
  console.log(JSON.stringify({
    type: 'refresh_token_shape',
    traceId,
    tokenPresent,
    tokenLength,
    tokenPrefix,
    tokenSuffix,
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
  
  // Get FROM number (client DID or fallback)
  let fromNumber = null;
  const dids = (f[FIELD.clients.dids] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (dids.length) fromNumber = dids[0];
  if (!fromNumber) fromNumber = TWILIO_FROM_NUMBER;
  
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
      await sendSms(process.env.ADMIN_NOTIFICATION_PHONE, adminMessage, TWILIO_FROM_NUMBER);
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





function parseMulti(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(String);
  return String(val).split(',').map(s => s.trim()).filter(Boolean);
}

function normalizeJob(jobText = '', tags = []) {
  const t = `${jobText} ${tags.join(' ')}`.toLowerCase();
  if (/tarp|emergency|collapse|ceiling/.test(t)) return 'Emergency Tarp';
  if (/gutter/.test(t)) return 'Gutters/Downspouts';
  if (/replace|tear.?off|new roof/.test(t)) return 'Full Replacement';
  if (/leak|drip|chimney|flashing|repair/.test(t)) return 'Leak Repair';
  return 'Estimate/Inspection';
}

/**
 * Strict E.164 normalization for phone numbers
 * Rules:
 * - If already starts with "+", keep it
 * - If 10 digits, prefix +1
 * - If 11 digits starting with 1, prefix "+" only (do not add another 1)
 * - Otherwise return empty string (invalid)
 */
function normalizePhone(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  
  // If already starts with "+", validate and return
  if (trimmed.startsWith('+')) {
    const digits = trimmed.replace(/\D/g, '');
    // Should be 11 digits (1 + 10) or 10 digits (assume US)
    if (digits.length === 11 && digits.startsWith('1')) return trimmed;
    if (digits.length === 10) return `+1${digits}`;
    return ''; // Invalid format
  }
  
  // Extract digits only
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';

  // Strict E.164 normalization
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`; // Prefix "+" only, don't add another 1
  }
  
  // Invalid format
  return '';
}

// Format E.164 phone number to pretty format (e.g., +14196019792 -> 419-601-9792)
function formatPhonePretty(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    // Remove leading 1
    const tenDigits = digits.slice(1);
    return `${tenDigits.slice(0, 3)}-${tenDigits.slice(3, 6)}-${tenDigits.slice(6)}`;
  }
  if (digits.length === 10) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  // Fallback: return as-is if not standard US format
  return phone;
}

// Extract first name only (first token before space)
function extractFirstName(fullName) {
  if (!fullName) return '';
  const trimmed = String(fullName).trim();
  const firstToken = trimmed.split(/\s+/)[0];
  return firstToken || trimmed;
}

/**
 * Normalize state abbreviation (e.g., "Ohio" -> "OH", "OH" -> "OH")
 * 
 * @param {string} state - State name or abbreviation
 * @returns {string} Normalized state abbreviation or empty string
 */
function normalizeState(state) {
  if (!state) return '';
  
  const stateStr = String(state).trim();
  const stateLower = stateStr.toLowerCase();
  
  // Common state mappings
  const stateMap = {
    'ohio': 'OH',
    'oh': 'OH',
    'michigan': 'MI',
    'mi': 'MI',
    'indiana': 'IN',
    'in': 'IN',
    'pennsylvania': 'PA',
    'pa': 'PA',
    'kentucky': 'KY',
    'ky': 'KY',
    'west virginia': 'WV',
    'wv': 'WV'
  };
  
  if (stateMap[stateLower]) {
    return stateMap[stateLower];
  }
  
  // If already 2 uppercase letters, return as-is
  if (stateStr.length === 2 && stateStr === stateStr.toUpperCase()) {
    return stateStr;
  }
  
  // Otherwise return empty (unknown state)
  return '';
}

/**
 * Parse address string to extract street, city, and zip components.
 * Handles various formats like "1501 Lafayette Boulevard, Toledo, OH 43402" or "1501 Lafayette Boulevard, Toledo".
 * 
 * @param {string} address - Full address string
 * @param {string} zip - Optional separate ZIP code
 * @returns {object} { street: string, city: string, zip: string }
 */
function parseAddress(address, zip = '') {
  if (!address) return { street: '', city: '', zip: '' };
  
  const addressStr = String(address).trim();
  const zipStr = String(zip || '').trim();
  
  // Try to extract ZIP from address if not provided separately
  // Pattern: 5 digits at the end, possibly preceded by state abbreviation
  const zipMatch = addressStr.match(/\b(\d{5})\b/);
  const extractedZip = zipMatch ? zipMatch[1] : zipStr;
  
  // Remove ZIP from address string for parsing
  let addressWithoutZip = addressStr.replace(/\b\d{5}\b/, '').trim();
  
  // Split by commas to get parts
  const parts = addressWithoutZip.split(',').map(s => s.trim()).filter(Boolean);
  
  if (parts.length === 0) {
    return { street: addressStr, city: '', zip: extractedZip };
  }
  
  // Last part is likely city (or city + state)
  const lastPart = parts[parts.length - 1];
  const streetParts = parts.slice(0, -1);
  const street = streetParts.join(', ') || addressStr;
  
  // Check if last part contains state abbreviation (2 uppercase letters)
  const stateMatch = lastPart.match(/\b([A-Z]{2})\b/);
  const city = stateMatch ? lastPart.replace(/\b[A-Z]{2}\b/, '').trim() : lastPart;
  
  return {
    street: street.trim(),
    city: city.trim(),
    zip: extractedZip
  };
}

/**
 * Format display address string without duplicate city names.
 * 
 * @param {string} streetAddress - Full address from caller (may already include city)
 * @param {string} city - City name (if captured separately)
 * @param {string} zip - ZIP code
 * @param {string} defaultState - Default state abbreviation (e.g., "OH") or empty string
 * @returns {string} Formatted address string (e.g., "1501 Lafayette Boulevard, Toledo, OH 43402")
 */
function formatDisplayAddress(streetAddress, city, zip, defaultState = '') {
  if (!streetAddress) return '';
  
  // Parse address to extract components
  const parsed = parseAddress(streetAddress, zip);
  
  // Use provided city if available, otherwise use parsed city
  const cityName = String(city || parsed.city || '').trim();
  const zipCode = parsed.zip || String(zip || '').trim();
  const state = normalizeState(defaultState);
  
  // Check if streetAddress already contains the city (case-insensitive)
  const streetLower = parsed.street.toLowerCase();
  const cityLower = cityName.toLowerCase();
  const cityAlreadyInStreet = cityName && streetLower.includes(cityLower);
  
  // Build address parts
  const parts = [parsed.street];
  
  // Only add city if it's not already in the street address
  if (cityName && !cityAlreadyInStreet) {
    parts.push(cityName);
  }
  
  // Add state if provided
  if (state) {
    parts.push(state);
  }
  
  // Add ZIP if provided
  if (zipCode) {
    parts.push(zipCode);
  }
  
  return parts.join(', ');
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
    /\bwater.*stain.*spread/i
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
    // Load client config
    const clientRec = await tblClients.find(clientId);
    const clientFields = clientRec.fields;
    
    // Resolve contact phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
    const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
    const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
    const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
    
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
      
      // Set failure state in lead record
      const now = new Date().toISOString();
      await tblLeads.update(leadId, {
        [FIELD.leads.ownerAckStatus]: 'NO NOTIFY PHONE',
        [FIELD.leads.failureCode]: 'OWNER_NOTIFY_EMPTY',
        [FIELD.leads.priority]: priority
      });
      
      return;
    }
    
    const urgentAckTimeoutMinutes = Number(clientFields[FIELD.clients.urgentAckTimeout] || 15); // default 15 minutes
    const urgentReminderCount = Number(clientFields[FIELD.clients.urgentReminderCount] || 3); // default 3 reminders
    const urgentEnableRing = Boolean(clientFields[FIELD.clients.urgentEnableRing]);
    
    // Determine FROM number
    let fromNumber = fromDid;
    if (!fromNumber) {
      const dids = parseMulti(clientFields[FIELD.clients.dids]);
      if (dids.length) fromNumber = dids[0];
      if (!fromNumber) fromNumber = TWILIO_FROM_NUMBER;
    }
    
    // Format caller phone for display
    const callerPhonePretty = formatPhonePretty(callerPhone);
    const slotDisplay = bookedWindow || 'NOT BOOKED';
    
    // Get default state from client config
    const defaultState = normalizeState(clientFields[FIELD.clients.defaultState] || '');
    
    // Parse and format address without duplicate cities
    const parsedAddr = parseAddress(serviceAddress || '', '');
    const displayAddress = formatDisplayAddress(
      serviceAddress || '',
      parsedAddr.city,
      parsedAddr.zip,
      defaultState
    );
    
    // Build SMS message with exact format requirements
    let smsBody;
    if (priority === 'DANGER') {
      smsBody = `DANGER:\n${callerName} ${callerPhonePretty} ${displayAddress}\nSlot: ${slotDisplay}\n${summary}\nReply ACK to acknowledge.`;
    } else {
      smsBody = `URGENT LEAK:\n${callerName} ${callerPhonePretty} ${displayAddress}\nSlot: ${slotDisplay}\n${summary}\nReply ACK to acknowledge.`;
    }
    
    // Send initial SMS to resolved contact
    await sendSms(targetPhone, smsBody, fromNumber);
    
    // Log owner contact resolution and SMS sent
    console.log('handleEscalation: Owner contact resolved and SMS sent', {
      leadId,
      callId,
      clientId,
      priority,
      targetPhone,
      usedFirstToNotify: !!firstToNotify,
      usedBackupToNotify: !firstToNotify && !!backupToNotify,
      usedAfterHours: !firstToNotify && !backupToNotify && !!afterHoursContact,
      urgentAckTimeoutMinutes,
      urgentReminderCount
    });
    
    // Update lead record with escalation tracking (state machine initialization)
    const now = new Date().toISOString();
    const updateFields = {
      [FIELD.leads.priority]: priority,
      [FIELD.leads.urgentFirstSentAt]: now,
      [FIELD.leads.urgentReminderSent]: 'Y',
      [FIELD.leads.urgentReminderAttempts]: 0,
      [FIELD.leads.urgentAckReceived]: 'N',
      [FIELD.leads.ownerAckStatus]: 'PENDING'
    };
    
    await tblLeads.update(leadId, updateFields);
    
    console.log('handleEscalation: Lead updated with escalation state', {
      leadId,
      callId,
      priority,
      urgentFirstSentAt: now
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
    const now = new Date().toISOString();
    const updateFields = {
      [FIELD.leads.urgentAckReceived]: 'Y',
      [FIELD.leads.urgentAckReceivedAt]: now,
      [FIELD.leads.ownerAckStatus]: 'ACKED'
    };
    
    await tblLeads.update(leadId, updateFields);
    
    // Get lead to log call ID
    const lead = await tblLeads.find(leadId);
    const callId = lead.fields[FIELD.leads.callId] || null;
    
    console.log('processAckReply: ACK received and lead updated', {
      leadId,
      callId,
      phone,
      urgentAckReceived: 'Y',
      ownerAckStatus: 'Acknowledged'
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
    
    // Find all leads with Pending ack status and priority URGENT or DANGER
    const formula = `AND({${FIELD.leads.ownerAckStatus}}='Pending', OR({${FIELD.leads.priority}}='URGENT', {${FIELD.leads.priority}}='DANGER'))`;
    
    const pendingLeads = await tblLeads.select({
      filterByFormula: formula,
      maxRecords: 100 // reasonable limit
    }).all();
    
    for (const lead of pendingLeads) {
      try {
        const fields = lead.fields;
        const clientId = fields[FIELD.leads.client];
        if (!clientId || !Array.isArray(clientId) || clientId.length === 0) continue;
        
        const clientRec = await tblClients.find(clientId[0]);
        const clientFields = clientRec.fields;
        
        const urgentAckTimeoutMinutes = Number(clientFields[FIELD.clients.urgentAckTimeout] || 15);
        const urgentReminderCount = Number(clientFields[FIELD.clients.urgentReminderCount] || 3);
        const urgentEnableRing = Boolean(clientFields[FIELD.clients.urgentEnableRing]);
        
        // Resolve contact phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
        const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
        const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
        const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
        
        // Resolve target phone: strict fallback order
        const targetPhone = firstToNotify || backupToNotify || afterHoursContact;
        if (!targetPhone) {
          console.warn('processEscalationReminders: No contact phone for lead', { leadId: lead.id, clientId: clientId[0] });
          continue;
        }
        
        const firstSentAt = fields[FIELD.leads.urgentFirstSentAt];
        if (!firstSentAt) continue; // Shouldn't happen, but be safe
        
        const reminderAttempts = Number(fields[FIELD.leads.urgentReminderAttempts] || 0);
        const lastReminderSentAt = fields[FIELD.leads.urgentReminderSentAt];
        
        // Determine time to check against: first sent for first reminder, last reminder for subsequent reminders
        let checkTime = new Date(firstSentAt);
        if (lastReminderSentAt && reminderAttempts > 0) {
          checkTime = new Date(lastReminderSentAt);
        }
        
        const minutesSinceCheckTime = (now - checkTime) / (1000 * 60);
        
        // Check if timeout has passed since first sent (for first reminder) or last reminder (for subsequent)
        // This ensures one reminder per timeout interval
        if (minutesSinceCheckTime < urgentAckTimeoutMinutes) {
          continue; // Not time yet
        }
        
        // Stop reminders after max attempts OR once acknowledged
        if (reminderAttempts >= urgentReminderCount) {
          // Mark as EXPIRED if max attempts reached
          await tblLeads.update(lead.id, {
            [FIELD.leads.ownerAckStatus]: 'EXPIRED'
          });
          continue;
        }
        
        // Use target phone (already resolved with fallback)
        const reminderTargetPhone = targetPhone;
        
        // Send reminder
        const callerName = fields[FIELD.leads.name] || 'Unknown';
        const callerPhone = fields[FIELD.leads.caller] || '';
        const serviceAddress = fields[FIELD.leads.address] || '';
        const summary = fields[FIELD.leads.desc] || fields[FIELD.leads.job] || '';
        const bookedWindow = fields[FIELD.leads.slot] || 'NOT BOOKED';
        const priority = fields[FIELD.leads.priority] || 'URGENT';
        const callId = fields[FIELD.leads.callId] || null;
        
        const callerPhonePretty = formatPhonePretty(callerPhone);
        
        // Get default state from client config
        const defaultState = normalizeState(clientFields[FIELD.clients.defaultState] || '');
        
        // Parse and format address without duplicate cities
        const parsedAddr = parseAddress(serviceAddress || '', '');
        const displayAddress = formatDisplayAddress(
          serviceAddress || '',
          parsedAddr.city,
          parsedAddr.zip,
          defaultState
        );
        
        // Determine FROM number
        let fromNumber = null;
        const dids = parseMulti(clientFields[FIELD.clients.dids]);
        if (dids.length) fromNumber = dids[0];
        if (!fromNumber) fromNumber = TWILIO_FROM_NUMBER;
        
        // Build reminder SMS with exact format
        let reminderBody;
        if (priority === 'DANGER') {
          reminderBody = `DANGER:\n${callerName} ${callerPhonePretty} ${displayAddress}\nSlot: ${bookedWindow}\n${summary}\nReply ACK to acknowledge.`;
        } else {
          reminderBody = `URGENT LEAK:\n${callerName} ${callerPhonePretty} ${displayAddress}\nSlot: ${bookedWindow}\n${summary}\nReply ACK to acknowledge.`;
        }
        
        await sendSms(reminderTargetPhone, reminderBody, fromNumber);
        
        // Update tracking
        const updateFields = {
          [FIELD.leads.urgentReminderSentAt]: now.toISOString(),
          [FIELD.leads.urgentReminderAttempts]: reminderAttempts + 1,
          [FIELD.leads.urgentReminderSent]: 'Y'
        };
        
        await tblLeads.update(lead.id, updateFields);
        
        console.log('processEscalationReminders: Reminder sent', {
          leadId: lead.id,
          callId,
          attempt: reminderAttempts + 1,
          targetPhone: reminderTargetPhone,
          usedFirstToNotify: reminderTargetPhone === firstToNotify,
          usedBackupToNotify: reminderTargetPhone === backupToNotify,
          usedAfterHours: reminderTargetPhone === afterHoursContact
        });
        
        // If this is the first reminder and Urgent Enable Ring is on, make outbound call
        if (reminderAttempts === 0 && urgentEnableRing && firstToNotify) {
          // Construct base URL from request if available, otherwise use env
          const baseUrl = process.env.BASE_URL || 'https://roof-ops.fly.dev';
          await makeUrgentRingCall(firstToNotify, fromNumber, baseUrl);
        }
        
        console.log(`Reminder sent for lead ${lead.id}, attempt ${reminderAttempts + 1}`);
        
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


/**
 * Generate customer confirmation SMS template with reschedule hint.
 * 
 * @param {string} businessName - Business name (e.g., "Braveheart Roofing")
 * @param {string} dayText - Human-readable day (e.g., "Tuesday, December 9")
 * @param {string} windowFormatted - Formatted window (e.g., "9–11 AM", "12–2 PM", "3–5 PM")
 * @param {boolean} isReschedule - Whether this is a reschedule (true) or new booking (false)
 * @returns {string} Complete SMS message with reschedule instructions
 */
function formatCustomerConfirmationSms(businessName, dayText, windowFormatted, isReschedule = false) {
  const bookingText = isReschedule
    ? `${businessName}: Your booking has been updated. ${dayText} between ${windowFormatted}.`
    : `${businessName}: You're booked for ${dayText} between ${windowFormatted}.`;
  
  const rescheduleHint = `If you need to reschedule, reply R to this text at least 24 hours before your window. Within 24 hours, please call this number instead.`;
  
  return `${bookingText} ${rescheduleHint}\nReply STOP to opt out.`;
}

/**
 * Send SMS via Twilio with error handling for invalid phone numbers (21211)
 * Returns { success: boolean, error?: string, errorCode?: number }
 */
async function sendSms(to, body, fromNumber) {
  console.log('sendSms called with:', { to, body, fromNumber });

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
  const bodyWithOptOut = body.includes(stopOptOut) ? body : `${body}${stopOptOut}`;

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
    const eventId = appointment.fields[FIELD.leads.id];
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

// ─────────────────────── Telephony ────────────────────────

// /voice — decides ring-first vs AI-first each call
app.post('/voice', async (req, res) => {
  const vr = new Twiml.VoiceResponse();
  try {
    const toDid = req.body.To;
    const client = await findClientByDid(toDid);
    const f = client.fields;
    const mode = f[FIELD.clients.routing] || 'AI First'; // "AI First" | "Ring First"

    if (mode === 'AI First') {
      vr.redirect('/fallback');
    } else {
      const timeout = Number(f[FIELD.clients.timeout] || 15);
      const dial = vr.dial({ timeout, action: '/fallback', answerOnBridge: true });
      const numOpts = f[FIELD.clients.screen] ? { url: '/screen' } : {};
      dial.number(numOpts, f[FIELD.clients.owner]);
    }
  } catch (e) {
    console.error('/voice error:', e);
    vr.say('Sorry, we are unavailable right now.');
    vr.hangup();
  }
  res.type('text/xml').send(vr.toString());
});

// Optional owner screening
app.post('/screen', (req, res) => {
  const vr = new Twiml.VoiceResponse();
  const g = vr.gather({ numDigits: 1, timeout: 4 });
  g.say('Service lead. Press 1 to accept.');
  res.type('text/xml').send(vr.toString());
});

// /fallback — start Vapi call with per-call context and return Vapi TwiML
// /fallback — start Vapi call with per-call context and return Vapi TwiML
app.post('/fallback', async (req, res) => {
  try {
    // 0) Basic inbound info
    console.log('FALLBACK in:', {
      To: req.body.To,
      From: req.body.From,
      CallSid: req.body.CallSid
    });

    // 1) Pull basics
    const toDid   = req.body.To;        // +1...
    const callSid = req.body.CallSid;
    const from    = req.body.From;

    // 2) Map DID -> client
    const client = await findClientByDid(toDid);
    const f = client.fields;

    // 3) Build variables

    // Resolve First-to-Notify phone (with fallback)
    const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
    
    // Compute caller_last4 deterministically from caller phone
    const callerPhoneRaw = from || '';
    const digits = callerPhoneRaw.replace(/\D/g, '');
    const callerLast4 = digits.length >= 4 ? digits.slice(-4) : null;
    
    // Get default state from client config and normalize it
    const defaultState = normalizeState(f[FIELD.clients.defaultState] || '');
    
    const vars = {
      business_name: asStr(f[FIELD.clients.name]),
      voice: asStr(f[FIELD.clients.voice] || 'friendly, concise'),
      service_zips: joinCsv(parseMulti(f[FIELD.clients.zips])),
      booking_style: asStr((f[FIELD.clients.style] || 'Windows')).toLowerCase(),
      windows: joinCsv(parseMulti(f[FIELD.clients.windows])),
      calendar_id: asStr(f[FIELD.clients.cal]),
      first_to_notify: firstToNotify || '',
      business_hours: asStr(f[FIELD.clients.hours] || ''),
      notes: asStr(f[FIELD.clients.notes] || ''),
      taxonomy: asStr(TAXONOMY.join(', ')),
      default_state: defaultState, // Default state abbreviation (e.g., "OH") for address formatting
      client_id: client.id,
      to_did: toDid,
      caller_phone: callerPhoneRaw || '',
      caller_last4: callerLast4 || null
    };
    console.log('vars being sent to Vapi:', vars);

    // 4) Build Vapi body (BYPASS mode)
    const body = {
      assistantId: process.env.VAPI_ASSISTANT_ID,
      phoneNumberId: process.env.VAPI_PHONE_NUMBER_ID,
      customer: { number: asStr(from) },
      phoneCallProviderBypassEnabled: true,
      assistantOverrides: { variableValues: vars },
      metadata: { client_id: client.id, callSid, toDid: toDid }
    };
    console.log('VAPI POST ->', process.env.VAPI_CALL_URL, JSON.stringify(body, null, 2));

    // 5) Call Vapi
    const r = await fetch(process.env.VAPI_CALL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.VAPI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    const txt = await r.text();
    console.log('VAPI <- status', r.status, 'raw:', txt.slice(0, 200));

    if (!r.ok) {
      console.error('Vapi /call failed:', txt);
      const vr = new Twiml.VoiceResponse();
      vr.say('Sorry, having trouble connecting.');
      vr.hangup();
      return res.type('text/xml').send(vr.toString());
    }

    let data = {};
    try { data = JSON.parse(txt); } catch {}

    const twiml =
      data?.phoneCallProviderDetails?.twiml ||
      data?.twiml;

    console.log('Twiml present?', !!twiml);

    if (twiml) {
      return res.type('text/xml').send(twiml);
    }

    // IMPORTANT: do NOT dial bridge here (that can look "outbound").
    console.error('No TwiML returned by Vapi; ending gracefully.');
    const vr2 = new Twiml.VoiceResponse();
    vr2.say('Please call back later.');
    vr2.hangup();
    return res.type('text/xml').send(vr2.toString());

  } catch (e) {
    console.error('/fallback error:', e);
    const vr = new Twiml.VoiceResponse();
    vr.say('We could not connect you right now. Please try again later.');
    return res.type('text/xml').send(vr.toString());
  }
});



// /sms — handle SMS including "R" reschedule requests
app.post('/sms', async (req, res) => {
  const vr = new Twiml.VoiceResponse();
  try {
    const from = req.body.From;  // Caller's phone number
    const to   = req.body.To;    // Source DID for inbound SMS
    const body = (req.body.Body || '').trim();

    // Handle "R" reschedule request (case-insensitive)
    if (body.toLowerCase() === 'r') {
      // Find client by DID
      let client;
      try {
        client = await findClientByDid(to);
      } catch (e) {
        console.error('/sms: client lookup failed for DID', to, e);
        await sendSms(from, "We don't see an appointment on file. Call this number and we'll help you get scheduled.", to);
        return res.type('text/xml').send('<Response/>');
      }

      // Find upcoming appointment
      const appointmentData = await findUpcomingAppointment(from);
      
      if (!appointmentData) {
        await sendSms(from, "We don't see an appointment on file. Call this number and we'll help you get scheduled.", to);
        return res.type('text/xml').send('<Response/>');
      }

      const { appointment, event, hoursUntilStart } = appointmentData;

      // Case A: hoursUntilStart >= TEXT_RESCHEDULE_CUTOFF_HOURS → allow SMS reschedule
      if (hoursUntilStart >= TEXT_RESCHEDULE_CUTOFF_HOURS) {
        // Generate 2-3 available windows
        const clientFields = (await tblClients.find(appointment.fields[FIELD.leads.client][0])).fields;
        const calId = clientFields[FIELD.clients.cal];
        const gcal = calendarForClient(clientFields);
        const clientTz = (clientFields[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) || TZ;
        
        const windows = parseMulti(clientFields[FIELD.clients.windows] || '9-11, 12-2, 3-5');
        const now = new Date();
        const todayIso = now.toISOString().slice(0, 10);
        const currentYear = now.getFullYear();

        // Find available slots for tomorrow and next weekday
        const options = [];
        const tomorrowIso = new Date(now);
        tomorrowIso.setDate(tomorrowIso.getDate() + 1);
        const tomorrowIsoStr = tomorrowIso.toISOString().slice(0, 10);

        // Try to find 2-3 options
        for (const window of windows.slice(0, 3)) {
          // Try tomorrow first
          const result = await findFirstAvailableSlot({
            gcal,
            calId,
            style: 'windows',
            preferredWindow: window,
            forDate: tomorrowIsoStr,
            todayIso,
            timeZone: clientTz,
            currentYear,
            maxDaysAhead: 7,
            minBufferMinutes: 120
          });

          if (result.ok && result.slot) {
            const slot = result.slot;
            const startDate = new Date(slot.startISO);
            const dayText = startDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
            
            options.push({
              id: options.length + 1,
              window: slot.window,
              startISO: slot.startISO,
              endISO: slot.endISO,
              dayText: dayText,
              label: `${dayText} ${slot.window === '9-11' ? '9–11am' : slot.window === '12-2' ? '12–2pm' : '3–5pm'}`
            });

            if (options.length >= 3) break;
          }
        }

        // If we don't have enough options, try next weekday
        if (options.length < 2) {
          for (let dayOffset = 2; dayOffset <= 7 && options.length < 3; dayOffset++) {
            const futureDate = new Date(now);
            futureDate.setDate(futureDate.getDate() + dayOffset);
            const futureIsoStr = futureDate.toISOString().slice(0, 10);

            for (const window of windows) {
              if (options.length >= 3) break;
              
              const result = await findFirstAvailableSlot({
                gcal,
                calId,
                style: 'windows',
                preferredWindow: window,
                forDate: futureIsoStr,
                todayIso,
                timeZone: clientTz,
                currentYear,
                maxDaysAhead: 7,
                minBufferMinutes: 120
              });

              if (result.ok && result.slot) {
                const slot = result.slot;
                const startDate = new Date(slot.startISO);
                const dayText = startDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
                
                // Check if we already have this option
                const exists = options.some(opt => opt.startISO === slot.startISO);
                if (!exists) {
                  options.push({
                    id: options.length + 1,
                    window: slot.window,
                    startISO: slot.startISO,
                    endISO: slot.endISO,
                    dayText: dayText,
                    label: `${dayText} ${slot.window === '9-11' ? '9–11am' : slot.window === '12-2' ? '12–2pm' : '3–5pm'}`
                  });
                }
              }
            }
          }
        }

        if (options.length === 0) {
          await sendSms(from, "We're having trouble finding available times right now. Please call this number and we'll help you reschedule.", to);
          return res.type('text/xml').send('<Response/>');
        }

        // Store options in a simple in-memory map (keyed by phone number)
        // In production, you might want to use Redis or a database
        if (!global.smsRescheduleOptions) global.smsRescheduleOptions = new Map();
        global.smsRescheduleOptions.set(from, {
          appointmentId: appointment.id,
          eventId: event.id,
          clientId: appointment.fields[FIELD.leads.client][0],
          options: options,
          expiresAt: Date.now() + (30 * 60 * 1000) // 30 minutes
        });

        // Build menu message
        const menuLines = options.map(opt => `> ${opt.id}) ${opt.label}`).join('\n');
        const menuMsg = `No problem, we can reschedule. Reply with a number:\n${menuLines}`;
        
        await sendSms(from, menuMsg, to);
        return res.type('text/xml').send('<Response/>');
      } 
      // Case B: hoursUntilStart < TEXT_RESCHEDULE_CUTOFF_HOURS → redirect to call
      else {
        await sendSms(from, "Because your visit is coming up soon, we need to talk to our scheduling line to reschedule. Please call this number and we'll help you pick a new time.", to);
        return res.type('text/xml').send('<Response/>');
      }
    }

    // Handle menu responses (1, 2, or 3)
    const menuChoice = body.match(/^[123]$/);
    if (menuChoice && global.smsRescheduleOptions) {
      const rescheduleData = global.smsRescheduleOptions.get(from);
      
      if (!rescheduleData || Date.now() > rescheduleData.expiresAt) {
        await sendSms(from, "That reschedule request has expired. Please text 'R' again to start over.", to);
        global.smsRescheduleOptions.delete(from);
        return res.type('text/xml').send('<Response/>');
      }

      const choiceNum = parseInt(menuChoice[0]);
      const chosenOption = rescheduleData.options.find(opt => opt.id === choiceNum);
      
      if (!chosenOption) {
        await sendSms(from, "Invalid choice. Please text 'R' to start over.", to);
        return res.type('text/xml').send('<Response/>');
      }

      // Use unified endpoint to reschedule
      try {
        const updateRes = await fetch(`http://localhost:${PORT}/api/appointments/update`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-app-secret': APP_SECRET
          },
          body: JSON.stringify({
            leadPhone: from,
            slot: {
              startAt: chosenOption.startISO,
              endAt: chosenOption.endISO
            },
            channel: 'sms',
            mode: 'reschedule',
            clientId: rescheduleData.clientId
          })
        });

        const result = await updateRes.json();

        if (!result.ok) {
          throw new Error(result.error || 'reschedule_failed');
        }

        // Format confirmation message using centralized template
        const startDate = new Date(chosenOption.startISO);
        const dayText = startDate.toLocaleDateString('en-US', {
          weekday: 'long',
          month: 'long',
          day: 'numeric'
        });

        const windowFormatted = chosenOption.window === '9-11' ? '9–11 AM' :
                                chosenOption.window === '12-2' ? '12–2 PM' :
                                '3–5 PM';

        // Get business name for SMS
        const client = await findClientByDid(to);
        const businessName = asStr(client.fields[FIELD.clients.name]);
        const confirmMsg = formatCustomerConfirmationSms(businessName, dayText, windowFormatted, true);
        await sendSms(from, confirmMsg, to);

        // Clean up
        global.smsRescheduleOptions.delete(from);
      } catch (e) {
        console.error('/sms: reschedule error', e);
        await sendSms(from, "We're having trouble updating your appointment. Please call this number and we'll help you.", to);
        global.smsRescheduleOptions.delete(from);
      }

      return res.type('text/xml').send('<Response/>');
    }

    // Handle ACK replies (for escalation) - match "ACK" case-insensitive
    const ackPattern = /^ack$/i;
    if (ackPattern.test(body.trim())) {
      try {
        // Find client by DID
        const client = await findClientByDid(to);
        const clientId = client.id;
        const clientFields = client.fields;
        
        // Get notification contact phones for matching (with fallback order)
        const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
        const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
        const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
        const fromNormalized = normalizePhone(from);
        
        // Verify the SMS is from a notified phone number (check all three)
        const isFromNotifiedPhone = (firstToNotify && fromNormalized === firstToNotify) ||
                                     (backupToNotify && fromNormalized === backupToNotify) ||
                                     (afterHoursContact && fromNormalized === afterHoursContact);
        
        if (!isFromNotifiedPhone) {
          console.warn('/sms: ACK received from non-notified phone', {
            from,
            fromNormalized,
            firstToNotify,
            backupToNotify,
            afterHoursContact
          });
          return res.type('text/xml').send('<Response/>');
        }
        
        // Find leads with Pending ack status for this client
        const formula = `AND({${FIELD.leads.client}}='${clientId}', {${FIELD.leads.ownerAckStatus}}='PENDING', OR({${FIELD.leads.priority}}='URGENT', {${FIELD.leads.priority}}='DANGER'))`;
        const pendingLeads = await tblLeads.select({
          filterByFormula: formula,
          maxRecords: 1,
          sort: [{ field: FIELD.leads.urgentFirstSentAt, direction: 'desc' }]
        }).all();
        
        if (pendingLeads.length > 0) {
          const lead = pendingLeads[0];
          const callId = lead.fields[FIELD.leads.callId] || null;
          
          await processAckReply(from, lead.id);
          
          console.log('/sms: ACK received and processed', {
            leadId: lead.id,
            callId,
            from,
            clientId
          });
          
          // Send confirmation
          await sendSms(from, 'ACK received. Escalation stopped.', to);
        }
      } catch (e) {
        console.error('/sms: ACK processing error', e);
      }
      return res.type('text/xml').send('<Response/>');
    }

    // Default: log SMS for other messages
    try {
      await tblLeads.create({
        fields: {
          [FIELD.leads.id]: `sms_${Date.now()}`,
          [FIELD.leads.caller]: from,
          [FIELD.leads.status]: 'INFO',
          [FIELD.leads.sourceDid]: to
        }
      });
    } catch (e) {
      console.error('/sms error:', e);
    }
  } catch (e) {
    console.error('/sms error:', e);
  }
  res.type('text/xml').send('<Response/>');
});



app.post('/vapi/assistant', async (req, res) => {
  try {
    // Defensive extraction of call ID from VAPI payload at the top
    const vapiCallId = req.body?.message?.call?.id || req.body?.call?.id || null;

    const msg = req.body?.message || {};
    const type = msg.type;

    // Only route assistant-request; ack everything else.
    if (type !== 'assistant-request') {
      return res.json({ ok: true });
    }

    // If call ID is missing for assistant-request, return 400 error instead of throwing
    if (!vapiCallId) {
      return res.status(400).json({ ok: false, error: 'missing_call_id' });
    }

    // Standardize call identity fields
    const callId = vapiCallId;  // Use extracted call ID
    const toDid = msg.phoneNumber?.number || null;   // DID Vapi is using
    const fromNumber = msg.customer?.number || null; // Caller number

    // Generate traceId: use callId if available, otherwise generate new
    const traceId = generateTraceId(callId);

    // Log structured request start
    logRequestStart('vapi_assistant_request', traceId, callId, null, toDid);

    if (!toDid) {
      console.error('No DID found on inbound assistant-request', { traceId, callId });
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: {
          error: 'no_did',
          from: fromNumber,
          call_id: callId
        }
      });
    }

    // Find the client based on DID
    let client;
    try {
      client = await findClientByDid(toDid);
      // Log client resolution after DID → client lookup
      logClientResolution(traceId, toDid, client);
    } catch (err) {
      console.warn('No client found for DID', toDid, err.message, { traceId, callId });
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: {
          noClientForDid: toDid,
          from: fromNumber,
          call_id: callId
        }
      });
    }

    const f = client.fields;
    const clientRecordId = client.id;

    // Let the assistant SEE today's date + year
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10); // "YYYY-MM-DD"
    const currentYear = now.getFullYear();

    // Resolve First-to-Notify phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
    const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
    const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
    const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');
    const notificationPhone = firstToNotify || backupToNotify || afterHoursContact;
    
    // Log First-to-Notify phone resolution
    console.log('/vapi/assistant: First-to-Notify phone resolved', {
      clientId: clientRecordId,
      callId,
      notificationPhone: notificationPhone || 'MISSING',
      usedFirstToNotify: !!firstToNotify,
      usedBackupToNotify: !firstToNotify && !!backupToNotify,
      usedAfterHours: !firstToNotify && !backupToNotify && !!afterHoursContact
    });

    // Compute caller_last4 deterministically from caller phone
    const callerPhoneRaw = fromNumber || '';
    const digits = callerPhoneRaw.replace(/\D/g, '');
    const callerLast4 = digits.length >= 4 ? digits.slice(-4) : null;

    // Get default state from client config and normalize it
    const defaultState = normalizeState(f[FIELD.clients.defaultState] || '');
    
    // Build variables for the Vapi assistant
    const vars = {
      business_name: asStr(f[FIELD.clients.name]),
      voice: asStr(f[FIELD.clients.voice] || 'friendly, concise'),
      service_zips: joinCsv(parseMulti(f[FIELD.clients.zips])),
      booking_style: asStr((f[FIELD.clients.style] || 'Windows')).toLowerCase(),
      windows: joinCsv(parseMulti(f[FIELD.clients.windows])),
      calendar_id: asStr(f[FIELD.clients.cal]),
      first_to_notify: notificationPhone || '', // Use resolved First-to-Notify phone (E.164 format)
      business_hours: asStr(f[FIELD.clients.hours] || ''),
      notes: asStr(f[FIELD.clients.notes] || ''),
      taxonomy: asStr(TAXONOMY.join(', ')),
      default_state: defaultState, // Default state abbreviation (e.g., "OH") for address formatting

      client_id: clientRecordId,
      to_did: toDid,

      // Call context
      call_id: callId || '',
      caller_phone: callerPhoneRaw || '',
      caller_last4: callerLast4 || null,

      // NEW: date helpers the model can use
      today_iso: todayIso,              // e.g. "2025-12-09"
      current_year: String(currentYear) // e.g. "2025"
    };

    console.log('VAPI VARS OUT:', vars, { traceId, callId });

    // Store context so tools can later resolve strictly by call_id
    // Store clientRecordId (Airtable record ID) for tool resolution
    if (callId) {
      setCallContext(callId, {
        clientRecordId: clientRecordId,
        toDid,
        fromNumber,
        today_iso: todayIso,
        current_year: currentYear
      });
    }

    return res.json({
      assistantId: process.env.VAPI_ASSISTANT_ID,
      assistantOverrides: {
        variableValues: vars
      },
      metadata: {
        client_id: client.id,
        toDid,
        from: fromNumber,
        call_id: vapiCallId
      }
    });
  } catch (e) {
    console.error('Error in /vapi/assistant', e);
    return res.status(500).json({ error: 'internal_error' });
  }
});




// ───────────────────────── OAuth Routes ────────────────────

// Start OAuth for a specific client
app.get('/oauth/start', async (req, res) => {
  try {
    const clientId = req.query.client_id;
    if (!clientId) return res.status(400).send('missing client_id');

    await tblClients.find(clientId); // sanity

    // Generate secure random state
    const stateValue = randomSecureString();
    const stateHash = crypto.createHash('sha256').update(stateValue).digest('hex');
    
    // Store state hash with 10-minute TTL
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await tblClients.update(clientId, {
      [FIELD.clients.calendarReauthTokenHash]: stateHash,
      [FIELD.clients.calendarReauthExpiresAt]: expiresAt
    });

    // Optional force consent screen mode for Google verification/demo purposes
    // When force_consent=true, Google will always show the consent screen
    // Otherwise, Google may skip consent if user has already approved
    const forceConsent = req.query.force_consent === 'true';

    const oauth2 = makeOAuthClient();
    // Request only minimal calendar scopes needed for events and freebusy
    const scopes = [
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.events.freebusy'
    ];
    
    // Check for force_reauth parameter - if true, delete stored refresh token
    const forceReauth = req.query.force_reauth === 'true';
    if (forceReauth) {
      // Clear the stored refresh token to force full re-consent
      await tblClients.update(clientId, {
        [FIELD.clients.googleRefresh]: null
      });
      console.log('force_reauth=true: Cleared stored refresh token for client', { clientId });
    }
    
    const authUrlOptions = {
      access_type: 'offline',
      include_granted_scopes: false, // Disable incremental scopes
      scope: scopes,
      state: JSON.stringify({ client_id: clientId, state: stateValue })
    };
    
    // Only include prompt=consent when explicitly requested (demo/verification mode) or force_reauth
    if (forceConsent || forceReauth) {
      authUrlOptions.prompt = 'consent';
    }
    
    const url = oauth2.generateAuthUrl(authUrlOptions);
    res.redirect(url);
  } catch (e) {
    console.error('/oauth/start', e);
    res.status(500).send('oauth start failed');
  }
});

// Google redirect URI
// ───────────────────────── Calendar Reauth Routes ────────────────────

/**
 * GET /calendar/reauth?token=...
 * Validates token and starts Google OAuth flow
 */
app.get('/calendar/reauth', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Invalid Link</h1>
            <p>Missing token parameter.</p>
          </body>
        </html>
      `);
    }
    
    // Hash the token to compare with stored hash
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    
    // Find client by token hash
    const formula = `{${FIELD.clients.calendarReauthTokenHash}}='${tokenHash}'`;
    const records = await tblClients.select({ filterByFormula: formula, maxRecords: 1 }).all();
    
    if (!records.length) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Link Expired</h1>
            <p>This link is invalid or has expired. Request a new one.</p>
          </body>
        </html>
      `);
    }
    
    const clientRecord = records[0];
    const f = clientRecord.fields;
    const clientRecordId = clientRecord.id;
    
    // Validate token hasn't expired
    const expiresAt = f[FIELD.clients.calendarReauthExpiresAt];
    if (!expiresAt || new Date(expiresAt) < new Date()) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Link Expired</h1>
            <p>This link has expired. Request a new one.</p>
          </body>
        </html>
      `);
    }
    
    // Validate token hasn't been used
    const usedAt = f[FIELD.clients.calendarReauthUsedAt];
    if (usedAt) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Link Already Used</h1>
            <p>This link has already been used. Request a new one.</p>
          </body>
        </html>
      `);
    }
    
    // Check 24h attempt limit
    const reauthAttempts = f[FIELD.clients.calendarReauthAttempts] || 0;
    const lastErrorAt = f[FIELD.clients.calendarLastErrorAt];
    if (lastErrorAt && reauthAttempts >= 3) {
      const hoursSinceLastError = (Date.now() - new Date(lastErrorAt).getTime()) / (1000 * 60 * 60);
      if (hoursSinceLastError < 24) {
        return res.status(429).send(`
          <html>
            <body style="font-family: sans-serif; padding: 40px; text-align: center;">
              <h1>Too Many Attempts</h1>
              <p>Too many reauthorization attempts. Please wait 24 hours before trying again.</p>
            </body>
          </html>
        `);
      }
    }
    
    // Generate secure OAuth state
    const stateValue = randomSecureString();
    const stateHash = crypto.createHash('sha256').update(stateValue).digest('hex');
    
    // Store state hash with 10-minute TTL for OAuth state validation
    // Note: We store the state hash in calendarReauthTokenHash field
    // The original tokenHash is passed in the state JSON for calendar reauth validation
    const stateExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    
    // Generate OAuth state with client ID, token hash, and state value for verification
    const state = JSON.stringify({ 
      client_id: clientRecordId, 
      token_hash: tokenHash,
      state: stateValue,
      type: 'calendar_reauth'
    });
    
    // Store state hash for OAuth validation (overwrites the token hash temporarily)
    // The token_hash in the state JSON is used for calendar reauth link validation
    await tblClients.update(clientRecordId, {
      [FIELD.clients.calendarReauthTokenHash]: stateHash, // Store state hash for OAuth validation
      [FIELD.clients.calendarReauthExpiresAt]: stateExpiresAt
    });
    
    // Start Google OAuth flow
    const oauth2 = makeOAuthClient();
    // Request only minimal calendar scopes needed for events and freebusy
    const authUrl = oauth2.generateAuthUrl({
      access_type: 'offline',
      include_granted_scopes: false, // Disable incremental scopes
      prompt: 'consent', // Force consent to get refresh token
      scope: [
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.events.freebusy'
      ],
      state: state
    });
    
    // Redirect to Google
    res.redirect(authUrl);
    
  } catch (e) {
    console.error('/calendar/reauth error', e);
    res.status(500).send(`
      <html>
        <body style="font-family: sans-serif; padding: 40px; text-align: center;">
          <h1>Error</h1>
          <p>An error occurred processing your request.</p>
        </body>
      </html>
    `);
  }
});

/**
 * GET /calendar/ping?client_id=RECORD_ID
 * Proof endpoint to test Google Calendar OAuth connection
 */
app.get('/calendar/ping', async (req, res) => {
  try {
    const clientId = req.query.client_id;
    if (!clientId) {
      return res.status(400).json({ ok: false, error: 'missing client_id' });
    }

    // Fetch client record from Airtable
    let clientRecord;
    try {
      clientRecord = await tblClients.find(clientId);
    } catch (findErr) {
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    const clientFields = clientRecord.fields;
    const refreshToken = clientFields[FIELD.clients.googleRefresh];

    if (!refreshToken || !refreshToken.trim()) {
      return res.status(400).json({ ok: false, error: 'no_refresh_token' });
    }

    // Use refresh token with googleapis OAuth2 client to obtain access token
    const oauth2 = makeOAuthClient();
    oauth2.setCredentials({ refresh_token: refreshToken });

    // Get access token (this will refresh if needed)
    let gotAccessToken = false;
    try {
      const { token } = await oauth2.getAccessToken();
      gotAccessToken = !!(token && token.trim().length > 0);
    } catch (tokenErr) {
      return res.status(400).json({ 
        ok: false, 
        error: 'failed_to_get_access_token',
        details: tokenErr.message 
      });
    }

    if (!gotAccessToken) {
      return res.status(400).json({ ok: false, error: 'no_access_token' });
    }

    // Call a small Google Calendar API method
    const gcal = google.calendar({ version: 'v3', auth: oauth2 });
    
    try {
      // Use calendarList.list as a simple test
      await gcal.calendarList.list({ maxResults: 1 });
    } catch (apiErr) {
      return res.status(500).json({ 
        ok: false, 
        error: 'calendar_api_error',
        details: apiErr.message 
      });
    }

    return res.status(200).json({ 
      ok: true, 
      provider: 'google', 
      gotAccessToken: true 
    });

  } catch (e) {
    console.error('/calendar/ping error', e);
    return res.status(500).json({ 
      ok: false, 
      error: 'internal_error',
      details: e.message 
    });
  }
});

app.get('/oauth/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Invalid Request</h1>
            <p>Missing code or state parameter.</p>
          </body>
        </html>
      `);
    }
    
    let parsed;
    try {
      parsed = JSON.parse(state);
    } catch (parseErr) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Invalid Request</h1>
            <p>Invalid state parameter format.</p>
          </body>
        </html>
      `);
    }
    
    const clientId = parsed.client_id;
    const stateValue = parsed.state;
    const isCalendarReauth = parsed.type === 'calendar_reauth';
    const tokenHash = parsed.token_hash;
    
    if (!clientId) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Invalid Request</h1>
            <p>Missing client_id in state.</p>
          </body>
        </html>
      `);
    }

    // Validate state parameter (for both regular OAuth and calendar reauth flows)
    if (!stateValue) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Invalid Request</h1>
            <p>Missing state value.</p>
          </body>
        </html>
      `);
    }

    // Look up stored state hash
    const clientRecord = await tblClients.find(clientId);
    const storedStateHash = clientRecord.fields[FIELD.clients.calendarReauthTokenHash];
    const expiresAt = clientRecord.fields[FIELD.clients.calendarReauthExpiresAt];
    
    // Hash the received state
    const receivedStateHash = crypto.createHash('sha256').update(stateValue).digest('hex');
    
    // Validate state hash matches
    if (!storedStateHash || storedStateHash !== receivedStateHash) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Link Expired</h1>
            <p>Link expired, request a new one.</p>
          </body>
        </html>
      `);
    }
    
    // Validate expiration
    if (!expiresAt || new Date(expiresAt) < new Date()) {
      return res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>Link Expired</h1>
            <p>Link expired, request a new one.</p>
          </body>
        </html>
      `);
    }

    const oauth2 = makeOAuthClient();
    const { tokens } = await oauth2.getToken(code);
    const refresh = tokens.refresh_token;
    const scopes = tokens.scope || '';

    // Log refresh token status (no secrets)
    const refreshTokenReturned = !!(refresh && refresh.trim().length > 0);
    const refreshTokenLength = refresh ? refresh.length : 0;
    const refreshTokenLast4 = refresh && refresh.length >= 4 ? refresh.slice(-4) : null;
    
    console.log('/oauth/callback: refresh_token status', {
      refresh_token_returned: refreshTokenReturned,
      refresh_token_length: refreshTokenLength,
      refresh_token_last_4: refreshTokenLast4,
      client_id: clientId
    });

    // Safety check: Verify granted scopes via tokeninfo API
    let tokeninfoScopes = null;
    if (tokens.access_token) {
      try {
        const tokeninfoUrl = `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(tokens.access_token)}`;
        const tokeninfoResponse = await fetch(tokeninfoUrl);
        if (tokeninfoResponse.ok) {
          const tokeninfo = await tokeninfoResponse.json();
          tokeninfoScopes = tokeninfo.scope || null;
          console.log('/oauth/callback: Tokeninfo scope verification', {
            client_id: clientId,
            granted_scopes: tokeninfoScopes,
            scope_array: tokeninfoScopes ? tokeninfoScopes.split(' ') : [],
            has_full_calendar_scope: tokeninfoScopes ? tokeninfoScopes.includes('https://www.googleapis.com/auth/calendar') : false,
            has_events_scope: tokeninfoScopes ? tokeninfoScopes.includes('https://www.googleapis.com/auth/calendar.events') : false,
            has_freebusy_scope: tokeninfoScopes ? tokeninfoScopes.includes('https://www.googleapis.com/auth/calendar.events.freebusy') : false
          });
        } else {
          console.warn('/oauth/callback: Failed to fetch tokeninfo', {
            client_id: clientId,
            status: tokeninfoResponse.status
          });
        }
      } catch (tokeninfoErr) {
        console.error('/oauth/callback: Error fetching tokeninfo', {
          client_id: clientId,
          error: tokeninfoErr.message
        });
      }
    }
    
    // Log the scopes from tokens object as well
    console.log('/oauth/callback: Granted scopes from tokens', {
      client_id: clientId,
      scopes_from_tokens: scopes,
      scopes_array: scopes ? scopes.split(' ') : []
    });

    // Update client record
    const updateFields = {
      [FIELD.clients.calendarProvider]: 'google',
      [FIELD.clients.calendarScopesGranted]: scopes
    };
    
    // Only update refresh token if it exists and is non-empty
    if (refreshTokenReturned) {
      updateFields[FIELD.clients.googleRefresh] = refresh;
    }
    // If refresh_token is missing, DO NOT overwrite the existing refresh token in Airtable
    
    // If this is a calendar reauth, mark as used and update status
    if (isCalendarReauth) {
      // Note: tokenHash validation was already done in /calendar/reauth route before starting OAuth
      // State hash validation was done above, so we can proceed with marking as used
      
      // Mark token as used
      updateFields[FIELD.clients.calendarReauthUsedAt] = new Date().toISOString();
      updateFields[FIELD.clients.calendarStatus] = 'CONNECTED'; // Set to healthy/connected status
      updateFields[FIELD.clients.calendarLastError] = null;
      updateFields[FIELD.clients.calendarLastErrorAt] = null;
      
      // Run health check (only if we got a refresh token)
      if (refreshTokenReturned) {
      try {
        const gcal = calendarForClient({ [FIELD.clients.googleRefresh]: refresh });
        const calId = clientRecord.fields[FIELD.clients.cal];
        if (calId) {
          // Quick health check - try to get calendar list
          await gcal.calendarList.list({ maxResults: 1 });
          console.log('Calendar reauth health check passed', { clientId });
        }
      } catch (healthErr) {
        console.error('Calendar reauth health check failed', { clientId, error: healthErr });
        updateFields[FIELD.clients.calendarStatus] = 'DEGRADED';
      }
      }
    } else {
      // For regular OAuth flow, clear the state hash after successful use
      updateFields[FIELD.clients.calendarReauthTokenHash] = null;
      updateFields[FIELD.clients.calendarReauthExpiresAt] = null;
      updateFields[FIELD.clients.calendarStatus] = 'CONNECTED';
    }

    await tblClients.update(clientId, updateFields);
    
    // Log which Airtable record was updated
    console.log('/oauth/callback: Airtable record updated', {
      airtable_record_id: clientId,
      refresh_token_returned: refreshTokenReturned,
      refresh_token_updated: refreshTokenReturned
    });
    
    if (isCalendarReauth) {
      res.send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h1>✅ Calendar Connected</h1>
            <p>Your calendar has been successfully reconnected.</p>
            <p>You can close this tab.</p>
          </body>
        </html>
      `);
    } else {
      res.send('Google connected ✅ — you can close this tab.');
    }
  } catch (e) {
    console.error('/oauth/callback', e);
    res.status(500).send(`
      <html>
        <body style="font-family: sans-serif; padding: 40px; text-align: center;">
          <h1>Error</h1>
          <p>OAuth callback failed. Please try again.</p>
        </body>
      </html>
    `);
  }
});

// Require shared secret on tool routes
function requireSecret(req, res, next) {
  const headerSecret = req.get('x-app-secret');
  const auth = req.get('authorization') || '';

  // Prefer x-app-secret, otherwise fall back to Bearer token
  let token = headerSecret;
  if (!token && auth.toLowerCase().startsWith('bearer ')) {
    token = auth.slice(7).trim(); // strip "Bearer "
  }

  console.log('requireSecret:', {
    headerSecret,
    auth,
    token,
    matches: token === APP_SECRET
  });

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


// ───────────────────────── Tools ───────────────────────────

// Send SMS (tool)
app.post('/tool/send_sms', requireSecret, async (req, res) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/send_sms] request:', JSON.stringify(req.body, null, 2));
  }
  
  try {
    const { to, body } = req.body || {};
    await sendSms(to, body);
    const result = { ok: true };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/send_sms] response:', JSON.stringify(result, null, 2));
    }
    
    res.json(result);
  } catch (e) {
    console.error('send_sms error', e);
    const errorResult = { ok: false };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/send_sms] error response:', JSON.stringify(errorResult, null, 2));
    }
    
    res.status(500).json(errorResult);
  }
});

// ───────────────────────── VAPI Tools ───────────────────────────

/**
 * POST /tool/book_appointment
 * 
 * VAPI tool for booking or rescheduling appointments.
 * Arguments:
 * - lead_phone (string, required)
 * - start_at (ISO string, required)
 * - end_at (ISO string, required)
 * - note (optional string)
 * - mode (string, must be "new" or "reschedule")
 * - call_id (for context resolution)
 */
app.post('/tool/book_appointment', requireSecret, async (req, res) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/book_appointment] request:', JSON.stringify(req.body, null, 2));
  }
  
  try {
    const p = req.body || {};
    const { lead_phone, start_at, end_at, note, mode = 'new', call_id } = p;

    if (!lead_phone || !start_at || !end_at) {
      const errorResult = { 
        ok: false, 
        error: 'missing_required_fields',
        message: 'lead_phone, start_at, and end_at are required'
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_appointment] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    if (mode !== 'new' && mode !== 'reschedule') {
      const errorResult = { 
        ok: false, 
        error: 'invalid_mode',
        message: 'mode must be "new" or "reschedule"'
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_appointment] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    // Resolve client from call context
    let clientId = null;
    let toDid = null;
    if (call_id) {
      const ctx = getCallContext(call_id);
      if (ctx) {
        clientId = ctx.clientId;
        toDid = ctx.toDid;
      }
    }

    if (!clientId) {
      const errorResult = { 
        ok: false, 
        error: 'missing_call_context',
        message: 'call_id required to resolve client'
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_appointment] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    // Call unified endpoint
    const updateRes = await fetch(`http://localhost:${PORT}/api/appointments/update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-app-secret': APP_SECRET
      },
      body: JSON.stringify({
        leadPhone: lead_phone,
        slot: { startAt: start_at, endAt: end_at },
        note: note,
        channel: 'voice',
        mode: mode,
        clientId: clientId,
        to_did: toDid,
        call_id: call_id
      })
    });

    const result = await updateRes.json();
    
    if (!result.ok) {
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_appointment] error response:', JSON.stringify(result, null, 2));
      }
      return res.status(updateRes.status || 500).json(result);
    }

    const response = {
      ok: true,
      type: result.type,
      appointment: result.appointment
    };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/book_appointment] response:', JSON.stringify(response, null, 2));
    }
    
    return res.json(response);
  } catch (e) {
    console.error('book_appointment error', e);
    const errorResult = { ok: false, error: 'server_error' };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/book_appointment] error response:', JSON.stringify(errorResult, null, 2));
    }
    
    return res.status(500).json(errorResult);
  }
});

/**
 * POST /tool/add_lead_note
 * 
 * VAPI tool for adding notes to a lead without changing appointments.
 * Arguments:
 * - lead_phone (string, required)
 * - note (string, required)
 * - call_id (for context resolution)
 */
app.post('/tool/add_lead_note', requireSecret, async (req, res) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/add_lead_note] request:', JSON.stringify(req.body, null, 2));
  }
  
  try {
    const p = req.body || {};
    const { lead_phone, note, call_id } = p;

    if (!lead_phone || !note) {
      const errorResult = { 
        ok: false, 
        error: 'missing_required_fields',
        message: 'lead_phone and note are required'
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/add_lead_note] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    // Resolve client from call context
    let clientId = null;
    let toDid = null;
    if (call_id) {
      const ctx = getCallContext(call_id);
      if (ctx) {
        clientId = ctx.clientId;
        toDid = ctx.toDid;
      }
    }

    if (!clientId) {
      const errorResult = { 
        ok: false, 
        error: 'missing_call_context',
        message: 'call_id required to resolve client'
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/add_lead_note] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    // Call unified endpoint
    const updateRes = await fetch(`http://localhost:${PORT}/api/appointments/update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-app-secret': APP_SECRET
      },
      body: JSON.stringify({
        leadPhone: lead_phone,
        note: note,
        channel: 'voice',
        mode: 'note-only',
        clientId: clientId,
        to_did: toDid,
        call_id: call_id
      })
    });

    const result = await updateRes.json();
    
    if (!result.ok) {
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/add_lead_note] error response:', JSON.stringify(result, null, 2));
      }
      return res.status(updateRes.status || 500).json(result);
    }

    const response = {
      ok: true,
      type: result.type,
      lead_id: result.lead_id
    };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/add_lead_note] response:', JSON.stringify(response, null, 2));
    }
    
    return res.json(response);
  } catch (e) {
    console.error('add_lead_note error', e);
    const errorResult = { ok: false, error: 'server_error' };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/add_lead_note] error response:', JSON.stringify(errorResult, null, 2));
    }
    
    return res.status(500).json(errorResult);
  }
});

// ───────────────────────── Unified Appointment Endpoint ───────────────────────────

/**
 * POST /api/appointments/update
 * 
 * Unified endpoint for:
 * - Creating new appointments
 * - Rescheduling existing appointments
 * - Adding notes only (without changing appointment)
 * 
 * Request body:
 * - leadPhone (string, required)
 * - slot (optional object with startAt, endAt ISO strings)
 * - note (optional string)
 * - channel (optional, "voice" | "sms")
 * - mode (optional, "new" | "reschedule" | "note-only")
 * - clientId (optional, will be inferred from context if not provided)
 */
app.post('/api/appointments/update', requireSecret, async (req, res) => {
  try {
    const p = req.body || {};
    const { leadPhone, slot, note, channel = 'voice', mode = 'new' } = p;

    if (!leadPhone) {
      return res.status(400).json({ ok: false, error: 'missing_lead_phone' });
    }

    // Resolve client - try from context first, then require clientId in body
    let clientId = p.clientId;
    if (!clientId) {
      // Try to get from call context if available
      const callId = p.call_id;
      if (callId) {
        const ctx = getCallContext(callId);
        if (ctx && ctx.clientId) {
          clientId = ctx.clientId;
        }
      }
    }

    // Get toDid from request or call context
    let toDid = p.to_did;
    if (!toDid && p.call_id) {
      const ctx = getCallContext(p.call_id);
      if (ctx && ctx.toDid) {
        toDid = ctx.toDid;
      }
    }

    if (!clientId) {
      // Fallback: find client by DID if provided
      if (toDid) {
        try {
          const client = await findClientByDid(toDid);
          clientId = client.id;
        } catch (e) {
          console.warn('Could not resolve client from DID:', e.message);
        }
      }
    }

    if (!clientId) {
      return res.status(400).json({ ok: false, error: 'missing_client_id' });
    }

    // Find or create lead
    const { lead, created: leadCreated } = await findOrCreateLead(leadPhone, clientId, {
      [FIELD.leads.name]: p.name || '',
      [FIELD.leads.address]: p.address || '',
      [FIELD.leads.job]: p.job || '',
      ...(p.roof_age_text && { [FIELD.leads.roof_age_text]: p.roof_age_text }),
    });

    const leadId = lead.id;

    // Handle note-only mode
    if (mode === 'note-only' || !slot) {
      // Append note to lead description
      const currentDesc = lead.fields[FIELD.leads.desc] || '';
      const timestamp = new Date().toISOString();
      const notePrefix = `[${channel} ${timestamp}]`;
      const newDesc = currentDesc 
        ? `${currentDesc}\n${notePrefix} ${note || ''}`
        : `${notePrefix} ${note || ''}`;

      await tblLeads.update(leadId, {
        [FIELD.leads.desc]: newDesc.trim()
      });

      return res.json({
        ok: true,
        type: 'note_saved',
        lead_id: leadId
      });
    }

    // Handle appointment booking/rescheduling
    const { startAt, endAt } = slot;
    if (!startAt || !endAt) {
      return res.status(400).json({ ok: false, error: 'missing_slot_times' });
    }

    // Find existing upcoming appointment
    const existingAppointment = await findUpcomingAppointmentForLead(leadId);

    // Case 1: No existing appointment - create new
    if (!existingAppointment) {
      if (mode === 'reschedule') {
        return res.status(400).json({ 
          ok: false, 
          error: 'no_existing_appointment',
          message: 'Cannot reschedule: no existing appointment found'
        });
      }

      // Create new appointment
      // First, create Google Calendar event
      const clientRec = await tblClients.find(clientId);
      const clientFields = clientRec.fields;
      const calId = clientFields[FIELD.clients.cal];
      if (!calId) {
        return res.status(400).json({ ok: false, error: 'missing_calendar_id' });
      }

      const gcal = calendarForClient(clientFields);
      const clientTz = (clientFields[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) || TZ;

      const firstName = extractFirstName(lead.fields[FIELD.leads.name] || p.name || 'Unknown');
      const address = lead.fields[FIELD.leads.address] || p.address || '';
      const job = lead.fields[FIELD.leads.job] || p.job || '';
      const jobNorm = lead.fields[FIELD.leads.jobNorm] || p.job_normalized || '';
      
      // Get default state from client config
      const defaultState = normalizeState(clientFields[FIELD.clients.defaultState] || '');
      
      // Parse and format address without duplicate cities
      const parsedAddr = parseAddress(address || '', p.zip || '');
      const displayAddress = formatDisplayAddress(
        address || '',
        parsedAddr.city,
        parsedAddr.zip || p.zip || '',
        defaultState
      );

      // Determine slot window from startAt time (convert to local timezone)
      const startDateForWindow = new Date(startAt);
      // Convert to local time in the client's timezone
      const localStartDate = new Date(startDateForWindow.toLocaleString('en-US', { timeZone: clientTz }));
      const startHour = localStartDate.getHours();
      let slotWindow = '';
      if (startHour >= 9 && startHour < 11) {
        slotWindow = '9-11';
      } else if (startHour >= 12 && startHour < 14) {
        slotWindow = '12-2';
      } else if (startHour >= 15 && startHour < 17) {
        slotWindow = '3-5';
      } else {
        // Fallback: try to infer from endAt or use a default
        slotWindow = '9-11'; // Default fallback
      }

      const roofAgeText = p.roof_age_text || (p.roof_age ? `~${p.roof_age} yrs` : null);
      const descParts = [
        `Phone: ${formatPhonePretty(leadPhone)}`,
        roofAgeText ? `Roof age: ${roofAgeText}` : null,
        note ? `Notes: ${note}` : null,
        p.access_notes ? `Access notes: ${p.access_notes}` : null
      ].filter(Boolean);

      let eventId;
      try {
        const ev = await gcal.events.insert({
          calendarId: calId,
          requestBody: {
            summary: `${firstName} – ${displayAddress} – ${job}`,
            description: descParts.join('\n'),
            start: { dateTime: startAt, timeZone: clientTz },
            end: { dateTime: endAt, timeZone: clientTz }
          }
        });
        eventId = ev.data.id;
      } catch (e) {
        console.error('Calendar event creation error:', e);
        return res.status(500).json({ ok: false, error: 'calendar_error' });
      }

      // Detect urgency and job type
      const urgencyResult = detectUrgency(job, descParts.join('\n') || note || '', p.tags || []);
      
      // Format booked window for escalation message
      const startDateForEscalation = new Date(startAt);
      const dayText = startDateForEscalation.toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric'
      });
      const windowFormatted = slotWindow === '9-11' ? '9–11 AM' :
                              slotWindow === '12-2' ? '12–2 PM' :
                              '3–5 PM';
      const bookedWindow = `${dayText} ${windowFormatted}`;

      // Create appointment record in Airtable
      const appointmentFields = {
        [FIELD.leads.id]: eventId, // Use event ID as appointment ID
        [FIELD.leads.client]: [clientId],
        [FIELD.leads.caller]: normalizePhone(leadPhone),
        [FIELD.leads.name]: firstName, // Store first name only
        [FIELD.leads.address]: address,
        [FIELD.leads.job]: job || 'Estimate/Inspection',
        [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm, // Use detected job type if available
        [FIELD.leads.slot]: slotWindow,
        [FIELD.leads.status]: 'Booked',
        // Note: Timestamp field is computed by Airtable - do not set startAt
        [FIELD.leads.endAt]: endAt,
        [FIELD.leads.source]: channel,
        [FIELD.leads.rescheduleCount]: 0,
        [FIELD.leads.desc]: descParts.join('\n') || note || '', // Notes field
        ...(p.roof_age_text && { [FIELD.leads.roof_age_text]: p.roof_age_text }),
        ...(p.transcript_url && { [FIELD.leads.transcript]: p.transcript_url }),
        ...(p.recording_url && { [FIELD.leads.recording]: p.recording_url }),
        ...(p.call_id && { [FIELD.leads.callId]: p.call_id }),
        ...(toDid && { [FIELD.leads.sourceDid]: toDid }),
        [FIELD.leads.updatedAt]: new Date().toISOString()
      };
      
      // Add priority if detected
      if (urgencyResult.priority) {
        appointmentFields[FIELD.leads.priority] = urgencyResult.priority;
      }

      // Upsert by event ID
      const filterFormula = `{${FIELD.leads.id}} = '${eventId}'`;
      const existing = await tblLeads.select({ filterByFormula, maxRecords: 1 }).all();
      
      let finalLeadId;
      if (existing.length) {
        await tblLeads.update(existing[0].id, appointmentFields);
        finalLeadId = existing[0].id;
      } else {
        const created = await tblLeads.create(appointmentFields);
        finalLeadId = created.id;
      }
      
      // Handle escalation if priority detected
      if (urgencyResult.priority) {
        const summary = descParts.join('; ') || job || 'Roofing issue';
        await handleEscalation({
          leadId: finalLeadId,
          clientId,
          priority: urgencyResult.priority,
          callerName: firstName,
          callerPhone: leadPhone,
          serviceAddress: address,
          summary,
          bookedWindow,
          fromDid: toDid,
          callId: p.call_id || null
        });
      }

      return res.json({
        ok: true,
        type: 'appointment_created',
        appointment: {
          id: eventId,
          leadId: finalLeadId,
          startAt,
          endAt,
          status: 'locked',
          source: channel
        }
      });
    }

    // Case 2: Existing appointment found
    if (mode === 'new') {
      // Don't create a second appointment, just append note
      const currentDesc = existingAppointment.fields[FIELD.leads.desc] || '';
      const newDesc = note ? `${currentDesc}\n${note}`.trim() : currentDesc;

      if (note) {
        await tblLeads.update(existingAppointment.id, {
          [FIELD.leads.desc]: newDesc
        });
      }

      return res.json({
        ok: true,
        type: 'already_booked',
        appointment: {
          id: existingAppointment.fields[FIELD.leads.id],
          leadId,
          startAt: existingAppointment.fields[FIELD.leads.startAt],
          endAt: existingAppointment.fields[FIELD.leads.endAt],
          status: existingAppointment.fields[FIELD.leads.status]
        }
      });
    }

    // Case 3: Reschedule existing appointment
    if (mode === 'reschedule') {
      const eventId = existingAppointment.fields[FIELD.leads.id];
      const clientRec = await tblClients.find(clientId);
      const clientFields = clientRec.fields;
      const calId = clientFields[FIELD.clients.cal];
      const gcal = calendarForClient(clientFields);
      const clientTz = (clientFields[FIELD.clients.timeZone] && String(clientFields[FIELD.clients.timeZone]).trim()) || TZ;

      // Update Google Calendar event
      try {
        const existingEvent = await gcal.events.get({
          calendarId: calId,
          eventId: eventId
        });

        await gcal.events.update({
          calendarId: calId,
          eventId: eventId,
          requestBody: {
            summary: existingEvent.data.summary,
            description: existingEvent.data.description,
            start: { dateTime: startAt, timeZone: clientTz },
            end: { dateTime: endAt, timeZone: clientTz }
          }
        });
      } catch (e) {
        console.error('Calendar event update error:', e);
        return res.status(500).json({ ok: false, error: 'calendar_update_error' });
      }

      // Update appointment record
      const rescheduleCount = (existingAppointment.fields[FIELD.leads.rescheduleCount] || 0) + 1;
      const currentDesc = existingAppointment.fields[FIELD.leads.desc] || '';
      const timestamp = new Date().toISOString();
      const rescheduleNote = note ? `\n[${channel} ${timestamp}] Reschedule: ${note}` : `\n[${channel} ${timestamp}] Rescheduled`;
      const newDesc = `${currentDesc}${rescheduleNote}`.trim();

      await tblLeads.update(existingAppointment.id, {
        // Note: Timestamp field is computed by Airtable - do not set startAt
        [FIELD.leads.endAt]: endAt,
        [FIELD.leads.rescheduleCount]: rescheduleCount,
        [FIELD.leads.source]: channel,
        [FIELD.leads.desc]: newDesc,
        [FIELD.leads.updatedAt]: new Date().toISOString()
      });

      return res.json({
        ok: true,
        type: 'appointment_rescheduled',
        appointment: {
          id: eventId,
          leadId,
          startAt,
          endAt,
          status: 'locked',
          rescheduleCount
        }
      });
    }

    return res.status(400).json({ ok: false, error: 'invalid_mode' });
  } catch (e) {
    console.error('/api/appointments/update error:', e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

app.post('/tool/log_lead', requireSecret, async (req, res) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/log_lead] request:', JSON.stringify(req.body, null, 2));
  }
  
  try {
    const p = req.body || {};

    // -----------------------------
    // Basic validation
    // -----------------------------
    if (!p.job) {
      return res.status(400).json({ ok: false, error: 'missing_job' });
    }

    // -----------------------------
    // NEW: Resolve client strictly by call_id -> context
    // -----------------------------
    const callId = p.call_id || p.callId || null;
    if (!callId) {
      console.warn('log_lead: missing call_id in payload');
      return res.status(400).json({ ok: false, error: 'missing_call_id' });
    }

    const ctx = getCallContext(callId);
if (!ctx) {
  console.warn('log_lead: no call context for call_id', callId);
  return res.status(400).json({ ok: false, error: 'call_context_not_found' });
}

const { clientId: ctxClientId, toDid, fromNumber } = ctx;

let client;
try {
  console.log('log_lead: resolving client from call context (DID)', toDid);
  client = await findClientByDid(toDid);

  if (ctxClientId && client.id !== ctxClientId) {
    console.warn(
      'log_lead: context clientId vs Airtable mismatch',
      ctxClientId,
      client.id
    );
  }
} catch (err) {
  console.error('log_lead: client lookup failed', err);
  return res.status(400).json({ ok: false, error: 'client_not_found' });
}



    if (!client) {
      console.warn('log_lead: client not found after lookup');
      const errorResult = { ok: false, error: 'client_not_found' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/log_lead] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(400).json(errorResult);
    }

    const f = client.fields;

    // -----------------------------
    // Build lead fields for Airtable
    // -----------------------------
    const rawPhone = p.phone || '';
    const phone = normalizePhone(rawPhone);

    const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);

    // For unbooked leads, we can use call_id (or timestamp) as the ID field
    const leadId =
      p.call_id ||
      p.lead_id ||
      new Date().toISOString();

    // Use caller_phone from call context (source of truth) for Caller Number field
    const callerPhoneFromContext = fromNumber || null;
    const normalizedCallerPhone = callerPhoneFromContext ? normalizePhone(callerPhoneFromContext) : (phone || rawPhone || '');
    
    // Detect urgency and job type
    const urgencyResult = detectUrgency(p.job || '', p.description || '', Array.isArray(p.tags) ? p.tags : []);
    const isUrgent = urgencyResult.priority === 'URGENT' || urgencyResult.priority === 'DANGER';
    
    const fields = {
      [FIELD.leads.id]:        leadId,
      [FIELD.leads.client]:    [client.id],
      [FIELD.leads.caller]:    normalizedCallerPhone, // Use caller_phone from context (never LLM-parsed)
      [FIELD.leads.name]:      p.name || '',
      [FIELD.leads.address]:   p.address || '',
      [FIELD.leads.job]:       p.job || '',
      [FIELD.leads.jobNorm]:   urgencyResult.jobType || jobNorm, // Use detected job type if urgent
      [FIELD.leads.slot]:      p.slot || '',
      [FIELD.leads.desc]:      p.description || '',
      [FIELD.leads.status]:    isUrgent ? 'New' : 'Pending', // Urgent leads start as "New"
      [FIELD.leads.tags]:      Array.isArray(p.tags) ? p.tags : undefined,
      [FIELD.leads.sourceDid]: toDid || '',
      [FIELD.leads.source]:    'Phone' // Always "Phone" for voice calls
      // Note: Timestamp field is computed by Airtable - do not set it
    };

    // Set Call ID if available
    if (FIELD.leads.callId && p.call_id) {
      fields[FIELD.leads.callId] = p.call_id;
    }
    
    // Set Priority if urgent/danger detected
    if (urgencyResult.priority) {
      fields[FIELD.leads.priority] = urgencyResult.priority;
    }
    
    // Set urgent governance fields if urgent
    if (isUrgent) {
      // Check if owner phone exists (same resolution as handleEscalation)
      const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
      const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
      const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');
      const ownerPhone = firstToNotify || backupToNotify || afterHoursContact;
      
      if (ownerPhone && ownerPhone.trim() !== '') {
        fields[FIELD.leads.ownerAckStatus] = 'PENDING';
      } else {
        fields[FIELD.leads.ownerAckStatus] = 'NO NOTIFY PHONE';
        fields[FIELD.leads.failureCode] = 'OWNER_NOTIFY_EMPTY';
      }
      fields[FIELD.leads.urgentAckReceived] = 'N';
      fields[FIELD.leads.urgentReminderAttempts] = 0;
      fields[FIELD.leads.urgentReminderSent] = 'N';
    }
    
    // Set transcript and recording URLs if available
    if (FIELD.leads.transcript && p.transcript_url) {
      fields[FIELD.leads.transcript] = p.transcript_url;
    }
    if (FIELD.leads.recording && p.recording_url) {
      fields[FIELD.leads.recording] = p.recording_url;
    }
    if (FIELD.leads.roof_age_text && p.roof_age_text) {
      fields[FIELD.leads.roof_age_text] = p.roof_age_text;
    }

    // -----------------------------
    // Create the lead in Airtable
    // -----------------------------
    let created;
    try {
      created = await tblLeads.create(fields);
    } catch (e) {
      console.error('log_lead Airtable error', e);
      const errorResult = { ok: false, error: 'airtable_error' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/log_lead] error response:', JSON.stringify(errorResult, null, 2));
      }
      return res.status(500).json(errorResult);
    }

    // Handle escalation if priority detected
    if (urgencyResult.priority) {
      const summary = p.description || p.job || 'Roofing issue';
      await handleEscalation({
        leadId: created.id,
        clientId: client.id,
        priority: urgencyResult.priority,
        callerName: p.name || 'Unknown',
        callerPhone: phone || rawPhone || '',
        serviceAddress: p.address || '',
        summary,
        bookedWindow: null, // Not booked yet
        fromDid: toDid,
        callId: p.call_id || null
      });
    }

    return res.json({
      ok: true,
      lead_id: created.id || leadId
    });
  } catch (e) {
    console.error('log_lead error', e);
    return res.status(500).json({ ok: false, error: 'unknown_error' });
  }
});


// Read-only availability check: lets the assistant "peek" at the schedule
app.post('/tool/check_availability', requireSecret, async (req, res) => {
  const p = req.body || {};
  const callId = p.call_id || p.callId || null;
  const traceId = generateTraceId(callId);
  
  // Log structured request start
  logRequestStart('check_availability_request', traceId, callId, null, p.to_did || p.toDid || p.did || null);
  
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/check_availability] request:', JSON.stringify(req.body, null, 2), { traceId, callId });
  }
  
  // Small helpers scoped to this route
  function formatDateIso(d) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function addDaysToIso(dateIso, days) {
    if (!dateIso) return null;
    const [y, m, d] = dateIso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
    const yyyy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  try {
    console.log('check_availability payload:', JSON.stringify(p, null, 2), { traceId });

    // -----------------------------
    // Resolve client strictly by call_id -> context
    // -----------------------------
    if (!callId) {
      console.warn('check_availability: missing call_id in payload', { traceId });
      return res.status(400).json({ ok: false, error: 'missing_call_id' });
    }

    const ctx = getCallContext(callId);
    if (!ctx) {
      console.warn('check_availability: no call context for', callId, { traceId });
      return res.status(400).json({ ok: false, error: 'call_context_not_found' });
    }

    const {
      clientId: ctxClientId,
      toDid,
      fromNumber,
      today_iso: ctxTodayIso,
      current_year: ctxCurrentYear
    } = ctx || {};

    if (!toDid) {
      console.warn('check_availability: context missing toDid', ctx, { traceId });
      return res.status(400).json({ ok: false, error: 'missing_did' });
    }

    // -----------------------------
    // Look up client by DID (same pattern as book_slot/log_lead)
    // -----------------------------
    let client;
    try {
      console.log('check_availability: resolving client from call context (DID)', toDid, { traceId });
      client = await findClientByDid(toDid);
      
      // Log client resolution after DID → client lookup
      logClientResolution(traceId, toDid, client);

      // Optional sanity check: log mismatch if Airtable ID != ctxClientId
      if (ctxClientId && client.id !== ctxClientId) {
        console.warn(
          'check_availability: context clientId vs Airtable mismatch',
          ctxClientId,
          client.id,
          { traceId }
        );
      }
    } catch (err) {
      console.error('check_availability: client lookup failed', err, { traceId });
      const errorResult = { ok: false, error: 'client_not_found' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/check_availability] error response:', JSON.stringify(errorResult, null, 2), { traceId });
      }
      return res.status(400).json(errorResult);
    }

    if (!client) {
      console.warn('check_availability: client not found after lookup', { traceId });
      const errorResult = { ok: false, error: 'client_not_found' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/check_availability] error response:', JSON.stringify(errorResult, null, 2), { traceId });
      }
      return res.status(400).json(errorResult);
    }

    const f = client.fields;

    // -----------------------------
    // Prepare inputs for the shared brain
    // -----------------------------
    const style =
      (p.style ||
        f[FIELD.clients.style] ||
        'windows');

    const preferredWindow = p.window || null; // e.g. "earliest", "9-11", "12-2"
    const rawForDate =
      typeof p.for_date === 'string' ? p.for_date.trim() : null;
    const providedForDate = rawForDate || null;

    // "Today" for this call, if VAPI gave it to us; otherwise fallback to server date
    const baseTodayIso = ctxTodayIso || formatDateIso(new Date());
    console.log('check_availability: baseTodayIso resolved as', baseTodayIso, { traceId });

    // Get timezone from client or use default
    const clientTz =
      (f[FIELD.clients.timeZone] && String(f[FIELD.clients.timeZone]).trim()) ||
      TZ; // fall back to env default if missing

    // Get current year from context or calculate
    const currentYear = ctxCurrentYear ? Number(ctxCurrentYear) : new Date().getFullYear();

    // Helper that calls the shared brain with reliability layer
    async function callBrain(forDate) {
      return await findFirstAvailableSlotWithReliability({
        clientRecord: client,
        traceId,
        style,
        preferredWindow,
        forDate: forDate || null,
        todayIso: baseTodayIso,
        timeZone: clientTz,
        currentYear: currentYear
      });
    }

    let result;

    // -----------------------------
    // 1) If the model explicitly passes a for_date, don't mess with it.
    // -----------------------------
    if (providedForDate) {
      result = await callBrain(providedForDate);
    }
    // -----------------------------
    // 2) Model asked for a specific window (e.g. "9-11") with NO for_date:
    //    - First, try that window today
    //    - If no_slots, automatically try the same window tomorrow
    // -----------------------------
    else if (style === 'windows' && preferredWindow && preferredWindow !== 'earliest') {
      // First attempt: today
      let firstResult = await callBrain(baseTodayIso);

      if (firstResult && firstResult.ok) {
        result = firstResult;
      } else if (firstResult && firstResult.error === 'no_slots') {
        console.log(
          'check_availability: no_slots for window',
          preferredWindow,
          'on',
          baseTodayIso,
          '— trying tomorrow',
          { traceId }
        );
        const tomorrowIso = addDaysToIso(baseTodayIso, 1);
        const secondResult = await callBrain(tomorrowIso);

        if (secondResult && secondResult.ok) {
          result = secondResult;
        } else {
          // Fall back to whatever the brain told us (no_slots or other error)
          result = secondResult || firstResult;
        }
      } else {
        // Some other error from firstResult
        result = firstResult;
      }
    }
    // -----------------------------
    // 3) "Earliest" or non-windows styles:
    //    Start from baseTodayIso and let the brain walk days ahead.
    // -----------------------------
    else {
      result = await callBrain(baseTodayIso);
    }

    // -----------------------------
    // Handle result
    // -----------------------------
    if (!result || result.ok === false) {
      const errorCode = result && result.error;

      if (errorCode === 'no_slots') {
        // No availability found in search range
        const errorResponse = { ok: false, error: 'no_slots' };
        if (process.env.NODE_ENV !== 'production') {
          console.log('[tool/check_availability] error response:', JSON.stringify(errorResponse, null, 2), { traceId });
        }
        return res.status(409).json(errorResponse);
      }

      if (errorCode === 'unsupported_style') {
        if (process.env.NODE_ENV !== 'production') {
          console.log('[tool/check_availability] error response:', JSON.stringify(result, null, 2), { traceId });
        }
        return res.status(400).json(result);
      }

      if (errorCode === 'calendar_freebusy_error') {
        // Log structured error if we have client record
        if (client && result?.originalError) {
          logGoogleError(traceId, client, result.originalError);
        }
        if (process.env.NODE_ENV !== 'production') {
          console.log('[tool/check_availability] error response:', JSON.stringify(result, null, 2), { traceId });
        }
        return res.status(502).json(result);
      }

      console.error('check_availability: brain returned error', result, { traceId });
      const errorResponse = result || { ok: false, error: 'unknown_error' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/check_availability] error response:', JSON.stringify(errorResponse, null, 2), { traceId });
      }
      return res.status(500).json(errorResponse);
    }

    // Success: return whatever the brain found
    // {
    //   ok: true,
    //   slot: {
    //     window: "9-11",
    //     startISO: "2025-12-11T14:00:00.000Z",
    //     endISO: "2025-12-11T16:00:00.000Z",
    //     day_text: "Thursday, December 11"
    //   }
    // }
    return res.json(result);
  } catch (err) {
    const errorName = err?.name || 'UnknownError';
    const errorMessage = err?.message || String(err);
    const firstStackLine = err?.stack?.split('\n')[0] || '';
    
    console.log(JSON.stringify({
      type: 'check_availability_error',
      traceId,
      errorName,
      errorMessage,
      firstStackLine
    }));
    
    console.error('check_availability error', err, { traceId });
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});




// Book Slot – pure "commit this exact slot" (no searching here)
app.post('/tool/book_slot', requireSecret, async (req, res) => {
  const p = req.body || {};
  const callId = p.call_id || p.callId || null;
  const traceId = generateTraceId(callId);
  
  // Log structured request start
  logRequestStart('book_slot_request', traceId, callId, null, p.to_did || p.toDid || p.did || null);
  
  if (process.env.NODE_ENV !== 'production') {
    console.log('[tool/book_slot] request:', JSON.stringify(req.body, null, 2), { traceId, callId });
  }
  
  try {

    // -----------------------------
    // Validate customer info - reject placeholders and missing values
    // -----------------------------
    function isPlaceholder(value) {
      if (!value || typeof value !== 'string') return true;
      const lower = value.toLowerCase().trim();
      // Check for bracketed placeholders
      if (value.includes('[') && value.includes(']')) return true;
      // Check for common placeholder phrases
      if (lower.includes('first name') || lower.includes('full address') || 
          lower.includes('placeholder') || lower.includes('example')) return true;
      // Check for empty or whitespace-only
      if (value.trim().length === 0) return true;
      return false;
    }

    const missingFields = [];
    if (isPlaceholder(p.name)) missingFields.push('name');
    if (isPlaceholder(p.address)) missingFields.push('address');
    if (isPlaceholder(p.job)) missingFields.push('job');
    
    // Phone can be missing if caller_phone will be used, but if provided it must not be a placeholder
    if (p.phone && isPlaceholder(p.phone)) missingFields.push('phone');

    if (missingFields.length > 0) {
      console.warn('book_slot: missing or placeholder customer info', { missingFields, payload: p, traceId });
      const errorResult = {
        ok: false,
        error: 'missing_customer_info',
        message: `The booking request is missing required customer information: ${missingFields.join(', ')}. Please collect ${missingFields.join(' and ')} from the caller before booking.`,
        missing_fields: missingFields
      };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_slot] error response:', JSON.stringify(errorResult, null, 2), { traceId });
      }
      return res.json(errorResult);
    }

    // -----------------------------
    // Resolve client strictly by call_id -> context
    // -----------------------------
    const callId = p.call_id || p.callId || null;
    if (!callId) {
      console.warn('book_slot: missing call_id in payload', { traceId });
      const errorResult = { ok: false, error: 'missing_call_id' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_slot] error response:', JSON.stringify(errorResult, null, 2), { traceId });
      }
      return res.status(400).json(errorResult);
    }

    const ctx = getCallContext(callId);
    if (!ctx) {
      console.warn('book_slot: no call context for call_id', callId, { traceId });
      const errorResult = { ok: false, error: 'call_context_not_found' };
      if (process.env.NODE_ENV !== 'production') {
        console.log('[tool/book_slot] error response:', JSON.stringify(errorResult, null, 2), { traceId });
      }
      return res.status(400).json(errorResult);
    }

    const {
      clientId: ctxClientId,
      toDid,
      fromNumber,
      bookedEventId: ctxBookedEventId,
      bookedSlot: ctxBookedSlot
    } = ctx;

    // -----------------------------
    // Look up client from DID
    // -----------------------------
    let client;
    try {
      console.log('book_slot: resolving client from call context (DID)', toDid, { traceId });
      client = await findClientByDid(toDid);
      
      // Log client resolution after DID → client lookup
      logClientResolution(traceId, toDid, client);

      // Optional sanity check: log mismatch if Airtable ID != ctxClientId
      if (ctxClientId && client.id !== ctxClientId) {
        console.warn(
          'book_slot: context clientId vs Airtable mismatch',
          ctxClientId,
          client.id,
          { traceId }
        );
      }
    } catch (err) {
      console.error('book_slot: client lookup failed', err, { traceId });
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    if (!client) {
      console.warn('book_slot: client not found after lookup', { traceId });
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    const f = client.fields;
    const clientId = client.id;
    const did = toDid || '';

    // -----------------------------
    // Time zone + calendar client
    // -----------------------------
    const clientTz =
      (f[FIELD.clients.timeZone] && String(f[FIELD.clients.timeZone]).trim()) ||
      TZ; // fall back to env default if missing

    const calId = f[FIELD.clients.cal];
    if (!calId) {
      return res.status(400).json({ ok: false, error: 'missing_calendar_id' });
    }

    const gcal = calendarForClient(f, traceId); // OAuth calendar client

    // -----------------------------
    // Helper function to format date as ISO (YYYY-MM-DD)
    // -----------------------------
    function formatDateIso(d) {
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    }

    // -----------------------------
    // Resolve base "today" and timezone (same pattern as check_availability)
    // -----------------------------
    const {
      today_iso: ctxTodayIso,
      current_year: ctxCurrentYear
    } = ctx || {};

    // "Today" for this call, if VAPI gave it to us; otherwise fallback to server date
    const baseTodayIso = ctxTodayIso || formatDateIso(new Date());
    console.log('book_slot: baseTodayIso resolved as', baseTodayIso);

    // Get current year from context or calculate
    const currentYear = ctxCurrentYear ? Number(ctxCurrentYear) : new Date().getFullYear();

    // -----------------------------
    // Determine forDate: use body.for_date if provided, otherwise baseTodayIso
    // -----------------------------
    const rawForDate = typeof p.for_date === 'string' ? p.for_date.trim() : '';
    const forDate = rawForDate && rawForDate !== '' ? rawForDate : baseTodayIso;

    // -----------------------------
    // Determine style and preferredWindow from request
    // -----------------------------
    const style = p.style || f[FIELD.clients.style] || 'windows';
    const preferredWindow = p.window || null; // e.g. 'earliest' or '3-5'

    // -----------------------------
    // Recompute the slot using findFirstAvailableSlot
    // -----------------------------
    console.log('book_slot -> findFirstAvailableSlot:', {
      calId,
      style,
      preferredWindow,
      forDate,
      todayIso: baseTodayIso,
      timeZone: clientTz,
      currentYear,
    });

    const slotResult = await findFirstAvailableSlotWithReliability({
      clientRecord: client,
      traceId,
      style,
      preferredWindow,
      forDate,
      todayIso: baseTodayIso,
      timeZone: clientTz,
      currentYear
    });

    // -----------------------------
    // Handle slot computation result
    // -----------------------------
    if (!slotResult || !slotResult.ok) {
      // Handle reliability layer error codes
      if (slotResult.code === 'NEEDS_REAUTH') {
        return res.json({ ok: false, code: 'NEEDS_REAUTH', message: slotResult.message || 'Calendar needs reconnect' });
      }
      
      if (slotResult.code === 'TEMP_UNAVAILABLE') {
        return res.json({ ok: false, code: 'TEMP_UNAVAILABLE', message: slotResult.message || 'Calendar temporarily unavailable' });
      }
      
      // Handle other errors
      const slotData = slotResult.data || slotResult;
      if (!slotData || !slotData.slot) {
        console.warn('book_slot: no slot found for window/date', {
          preferredWindow,
          forDate,
          error: slotData?.error
        });
        return res.json({
          ok: false,
          error: 'no_slot_found_for_window',
          message: 'No available slot was found for that window/date. Please call check_availability again to find the next available time and confirm it with the caller.'
        });
      }
    }
    
    const slotData = slotResult.data || slotResult;
    const slot = slotData.slot;
    console.log('book_slot: slot found', {
      window: slot.window,
      startISO: slot.startISO,
      endISO: slot.endISO,
      day_text: slot.day_text,
      for_date: slot.for_date
    });

    // Extract slot fields - use EXACT values from slot (same as check_availability)
    // CRITICAL: Never generate or convert dates - use tool strings verbatim
    const startISO = slot.startISO;
    const endISO = slot.endISO;
    const winLabel = slot.window;
    const dayText = slot.day_text; // Use EXACT day_text from slot (do not regenerate)
    const slotWindowLabel = slot.window_label; // Use EXACT window_label from slot (do not regenerate)
    const slotForDate = slot.for_date || forDate;

    const booked = {
      startISO,
      endISO,
      winLabel,
      forDate: slotForDate
    };

    // Use window_label from slot EXACTLY as provided (do not regenerate)
    // CRITICAL: Never generate or convert dates - use tool strings verbatim
    // The assistant MUST use day_text and window_label exactly as returned - do not modify
    const windowLabel = slotWindowLabel || (() => {
      // Fallback only if window_label missing (shouldn't happen, but be safe)
      switch (booked.winLabel) {
        case '9-11':
        case '9–11':
          return 'between 9 and 11 in the morning';
        case '12-2':
        case '12–2':
          return 'between 12 and 2 in the afternoon';
        case '3-5':
          return 'between 3 and 5 in the afternoon';
        default:
          return `between ${booked.winLabel}`;
      }
    })();

    // -----------------------------
    // Create or UPDATE the calendar event
    // -----------------------------
    const rawPhone = p.phone || '';
    const phone = normalizePhone(rawPhone);

    const humanSummary = `Booked ${booked.winLabel} on ${dayText}`;

    // Check if this is a reschedule: either from context or explicit flag
    const isReschedule = !!ctxBookedEventId || !!p.is_reschedule || !!p.phone_reschedule;
    let eventId = ctxBookedEventId || p.existing_event_id || null;

    // Extract first name only for display
    const firstName = extractFirstName(p.name || 'Unknown');
    
    // Build description with roof age and access notes
    const roofAgeText = p.roof_age_text || (p.roof_age ? `~${p.roof_age} yrs` : null);
    const descParts = [
      `Phone: ${formatPhonePretty(phone || rawPhone || '')}`,
      roofAgeText ? `Roof age: ${roofAgeText}` : null,
      p.description ? `Notes: ${p.description}` : null,
      p.access_notes ? `Access notes: ${p.access_notes}` : null
    ].filter(Boolean);

    // Get default state from client config
    const defaultState = normalizeState(f[FIELD.clients.defaultState] || '');
    
    // Parse address to extract city and zip
    const parsedAddr = parseAddress(p.address || '', p.zip || '');
    
    // Format display address without duplicate cities for calendar summary
    const displayAddress = formatDisplayAddress(
      p.address || '',
      parsedAddr.city,
      parsedAddr.zip || p.zip || '',
      defaultState
    );
    
    const requestBody = {
      summary: `${firstName} – ${displayAddress} – ${p.job || ''}`,
      description: descParts.join('\n'),
      start: { dateTime: booked.startISO, timeZone: clientTz },
      end:   { dateTime: booked.endISO,   timeZone: clientTz }
    };

    // Create or update calendar event using reliability layer
    const eventResult = await withGoogleCalendar(client, traceId, async (gcal, calId) => {
      if (isReschedule && eventId) {
        console.log('Updating GCal event', {
          calId,
          eventId,
          startISO: booked.startISO,
          endISO: booked.endISO,
          name: p.name,
          address: p.address,
          job: p.job,
          traceId
        });

        return await gcal.events.update({
          calendarId: calId,
          eventId,
          requestBody
        });
      } else {
        console.log('Creating GCal event', {
          calId,
          startISO: booked.startISO,
          endISO: booked.endISO,
          name: p.name,
          address: p.address,
          job: p.job,
          traceId
        });

        return await gcal.events.insert({
          calendarId: calId,
          requestBody
        });
      }
    });
    
    // Handle reliability layer error codes
    if (!eventResult.ok) {
      if (eventResult.code === 'NEEDS_REAUTH') {
        return res.json({ ok: false, code: 'NEEDS_REAUTH', message: eventResult.message || 'Calendar needs reconnect' });
      }
      
      if (eventResult.code === 'TEMP_UNAVAILABLE') {
        return res.json({ ok: false, code: 'TEMP_UNAVAILABLE', message: eventResult.message || 'Calendar temporarily unavailable' });
      }
      
      return res.status(500).json({ ok: false, error: 'calendar_insert_error' });
    }
    
    const ev = eventResult.data;

    if (!ev || !ev.data || !ev.data.id) {
      console.error('gcal events.* returned no event id', ev);
      return res.status(500).json({ ok: false, error: 'calendar_no_event_id' });
    }

    eventId = ev.data.id;

    // -----------------------------
    // If access_notes provided and event already exists, update it
    // -----------------------------
    if (p.access_notes && ctxBookedEventId && eventId === ctxBookedEventId) {
      // Event already exists, update with access notes
      const updatedDescParts = [
        requestBody.description,
        `Access notes: ${p.access_notes}`
      ].filter(Boolean);
      
      try {
        await gcal.events.patch({
          calendarId: calId,
          eventId: eventId,
          requestBody: {
            description: updatedDescParts.join('\n')
          }
        });
        console.log('book_slot: updated event with access notes', { eventId });
      } catch (e) {
        console.error('book_slot: failed to update event with access notes', e);
        // Non-fatal, continue
      }
    }

    // -----------------------------
    // Persist booking back into call context (for this call_id)
    // -----------------------------
    setCallContext(callId, {
      ...ctx,
      bookedEventId: eventId,
      bookedSlot: {
        startISO: booked.startISO,
        endISO: booked.endISO,
        window: booked.winLabel,
        day_text: dayText,
        for_date: booked.forDate
      }
    });

    // -----------------------------
    // Best-effort SMS + Airtable logging (UPSERT)
    // -----------------------------
    try {
      // From number priority:
      // 1) the DID Twilio dialed
      // 2) first client DID
      // 3) TWILIO_FROM_NUMBER fallback
      let fromDid = did;
      if (!fromDid) {
        const list = (f[FIELD.clients.dids] || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        if (list.length) fromDid = list[0];
      }
      if (!fromDid) {
        fromDid = TWILIO_FROM_NUMBER;
      }

      // Get business name for SMS messages
      const businessName = asStr(f[FIELD.clients.name]);
      
      // Build window formatted string for SMS (used by both owner and customer SMS)
      const windowLabelForSms = slotWindowLabel || (() => {
        switch (booked.winLabel) {
          case '9-11':
          case '9–11':
            return 'between 9 and 11 in the morning';
          case '12-2':
          case '12–2':
            return 'between 12 and 2 in the afternoon';
          case '3-5':
            return 'between 3 and 5 in the afternoon';
          default:
            return `between ${booked.winLabel}`;
        }
      })();
      const windowFormatted = windowLabelForSms.replace('between ', '').replace(' in the morning', ' AM').replace(' in the afternoon', ' PM');
      
      // Build customer confirmation SMS message (always build, send if caller_phone available)
      const customerMsg = formatCustomerConfirmationSms(businessName, dayText, windowFormatted, isReschedule);
      
      // Resolve First-to-Notify contact phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
      const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
      const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
      const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');
      
      // Determine which phone to use (strict fallback order)
      const notificationPhone = firstToNotify || backupToNotify || afterHoursContact;
      
      // Send First-to-Notify SMS if phone available (booking still succeeds if not)
      if (notificationPhone && notificationPhone.trim() !== '') {
        // Extract first name and format phone nicely
        const firstName = extractFirstName(p.name || '');
        const prettyPhone = formatPhonePretty(phone || rawPhone || '');
        
        // Extract city from address (simple: take last comma-separated part before ZIP)
        const addressParts = (p.address || '').split(',').map(s => s.trim());
        const city = addressParts.length > 1 ? addressParts[addressParts.length - 1] : '';
        
        // Build First-to-Notify SMS with roof age and access notes if present
        const notificationNotes = [];
        const roofAgeText = p.roof_age_text || (p.roof_age ? `~${p.roof_age} yrs` : null);
        if (roofAgeText) notificationNotes.push(`Roof age: ${roofAgeText}`);
        if (p.access_notes) notificationNotes.push(p.access_notes);
        const notesText = notificationNotes.length > 0 ? ` ${notificationNotes.join('. ')}.` : '';
        
        const notificationMsg = isReschedule
          ? `Updated ${businessName} booking: ${firstName} – ${p.address || ''}${city ? `, ${city}` : ''} – ${windowFormatted} on ${dayText}. Phone: ${prettyPhone}.${notesText}`
          : `New ${businessName} booking: ${firstName} – ${p.address || ''}${city ? `, ${city}` : ''} – ${windowFormatted} on ${dayText}. Phone: ${prettyPhone}.${notesText}`;

        await sendSms(notificationPhone, notificationMsg, fromDid);
        
        console.log('book_slot: First-to-Notify SMS sent', {
          clientId,
          leadId: eventId,
          callId,
          notificationPhone,
          usedFirstToNotify: !!firstToNotify,
          usedBackupToNotify: !firstToNotify && !!backupToNotify,
          usedAfterHours: !firstToNotify && !backupToNotify && !!afterHoursContact
        });
      } else {
        console.error('book_slot: No valid First-to-Notify phone found', {
          clientId,
          leadId: eventId,
          callId,
          firstToNotify: firstToNotify || 'MISSING',
          backupToNotify: backupToNotify || 'MISSING',
          afterHoursContact: afterHoursContact || 'MISSING'
        });
        // Skip notification SMS, booking still succeeds
      }
      
      // Customer SMS: ALWAYS send if caller_phone available (use call context, never LLM-parsed)
      const customerPhoneFromContext = ctx?.fromNumber || null;
      const customerPhone = customerPhoneFromContext ? normalizePhone(customerPhoneFromContext) : null;
      
      if (customerPhone) {
        try {
          const smsResult = await sendSms(customerPhone, customerMsg, fromDid);
          
          // Handle Twilio 21211 (Invalid To) error - log but don't fail booking
          if (!smsResult.success && smsResult.errorCode === 21211) {
            console.error('book_slot: Customer SMS failed with 21211 (invalid phone)', {
              clientId,
              callId,
              originalPhone: customerPhoneFromContext,
              normalizedPhone: customerPhone,
              leadId: eventId
            });
            // Booking still succeeds - just log the SMS failure
          } else if (smsResult.success) {
            console.log('book_slot: Customer SMS sent', {
              clientId,
              callId,
              leadId: eventId,
              customerPhone
            });
          }
        } catch (smsError) {
          // Catch any SMS errors and log but don't fail booking
          console.error('book_slot: Customer SMS error (booking still succeeds)', {
            clientId,
            callId,
            leadId: eventId,
            customerPhone,
            error: smsError
          });
        }
      } else {
        console.warn('book_slot: No caller_phone in context, skipping customer SMS', {
          clientId,
          callId,
          leadId: eventId,
          hasContext: !!ctx,
          fromNumber: ctx?.fromNumber
        });
      }

      const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);

      // Use caller_phone from call context (source of truth) for Caller Number field
      const callerPhoneFromContextForFields = ctx?.fromNumber || null;
      const normalizedCallerPhone = callerPhoneFromContextForFields ? normalizePhone(callerPhoneFromContextForFields) : (phone || rawPhone || '');
      
      // Detect urgency and set Priority/Job Type
      const urgencyResult = detectUrgency(p.job || '', p.description || '', Array.isArray(p.tags) ? p.tags : []);
      const isUrgent = urgencyResult.priority === 'URGENT' || urgencyResult.priority === 'DANGER';
      
      const fields = {
        [FIELD.leads.id]: eventId,
        [FIELD.leads.client]: [clientId],
        [FIELD.leads.caller]: normalizedCallerPhone, // Use caller_phone from context (never LLM-parsed)
        [FIELD.leads.name]: p.name || '',
        [FIELD.leads.address]: p.address || '',
        [FIELD.leads.job]: p.job || '',
        [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm, // Use detected job type if urgent
        [FIELD.leads.slot]: humanSummary,
        [FIELD.leads.desc]: p.description || '',
        [FIELD.leads.status]: isUrgent ? 'New' : 'Confirmed', // Urgent leads start as "New"
        [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
        [FIELD.leads.sourceDid]: did || '',
        [FIELD.leads.source]: 'Phone' // Always "Phone" for voice calls
        // Note: Timestamp field is computed by Airtable - do not set startAt
      };

      // Set Call ID if available
      if (FIELD.leads.callId && p.call_id) {
        fields[FIELD.leads.callId] = p.call_id;
      }
      
      // Set Priority if urgent/danger detected
      if (urgencyResult.priority) {
        fields[FIELD.leads.priority] = urgencyResult.priority;
      }
      
      // Set urgent governance fields if urgent
      if (isUrgent) {
        // Check if First-to-Notify phone exists (same resolution as handleEscalation)
        const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
        const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
        const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');
        const notificationPhone = firstToNotify || backupToNotify || afterHoursContact;
        
        if (notificationPhone && notificationPhone.trim() !== '') {
          fields[FIELD.leads.ownerAckStatus] = 'PENDING';
        } else {
          fields[FIELD.leads.ownerAckStatus] = 'NO NOTIFY PHONE';
          fields[FIELD.leads.failureCode] = 'OWNER_NOTIFY_EMPTY';
        }
        fields[FIELD.leads.urgentAckReceived] = 'N';
        fields[FIELD.leads.urgentReminderAttempts] = 0;
        fields[FIELD.leads.urgentReminderSent] = 'N';
      }
      
      // Set transcript and recording URLs if available
      if (FIELD.leads.transcript && p.transcript_url) {
        fields[FIELD.leads.transcript] = p.transcript_url;
      }
      if (FIELD.leads.recording && p.recording_url) {
        fields[FIELD.leads.recording] = p.recording_url;
      }

      // Upsert into Airtable by Lead ID (= eventId)
      const filterFormula = `{${FIELD.leads.id}} = '${eventId}'`;
      const existing = await tblLeads
        .select({ filterByFormula: filterFormula, maxRecords: 1 })
        .all();

      // Handle reschedule flags if this is a reschedule
      if (isReschedule && existing.length) {
        const existingRec = existing[0];
        const rescheduleCount = (existingRec.fields['Reschedule Count'] || 0) + 1;
        const now = new Date();
        const startDate = new Date(booked.startISO);
        const hoursUntilStart = (startDate - now) / (1000 * 60 * 60);
        
        // Set reschedule flags based on context
        const updateFields = {
          ...fields,
          'Reschedule Count': rescheduleCount
        };

        // Check if this is a phone reschedule (from voice agent)
        if (p.phone_reschedule) {
          updateFields['Phone Reschedule'] = true;
          if (hoursUntilStart <= 24) {
            updateFields['Late Reschedule'] = true;
          }
        }

        // Check if this is a critical reschedule (< 3 hours)
        if (hoursUntilStart < VOICE_HARD_CUTOFF_HOURS) {
          updateFields['Critical Reschedule'] = true;
        }

        // Add reason if provided
        if (p.reschedule_reason) {
          const currentNotes = existingRec.fields[FIELD.leads.desc] || '';
          updateFields[FIELD.leads.desc] = `${currentNotes}\nReschedule reason: ${p.reschedule_reason}`.trim();
        }

        await tblLeads.update(existing[0].id, updateFields);
      } else if (existing.length) {
        await tblLeads.update(existing[0].id, fields);
      } else {
        await tblLeads.create(fields);
      }
    } catch (logErr) {
      console.error('book_slot post-booking log error', logErr);
      // booking is on calendar already; don't change response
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
    const spokenConfirmation = `${spokenDate} ${spokenWindow}`;

    // Response uses windowLabel and dayText defined earlier (from slot, verbatim)
    // CRITICAL: Never generate or convert dates - use tool strings verbatim
    const response = {
      ok: true,
      event_id: eventId,
      slot: {
        startISO: booked.startISO,
        endISO: booked.endISO,
        window: booked.winLabel,
        window_label: windowLabel, // Use EXACT window_label from slot (same as check_availability)
        for_date: booked.forDate,
        day_text: dayText, // Use EXACT day_text from slot (same as check_availability) - NEVER regenerate
        // CRITICAL: Assistant must use these verbatim - never compute dates
        spoken_date: spokenDate,           // e.g. "Monday, December 22"
        spoken_window: spokenWindow,       // e.g. "between 3 and 5 PM"
        spoken_confirmation: spokenConfirmation // e.g. "Monday, December 22 between 3 and 5 PM"
      },
      summary: humanSummary,
      rescheduled: isReschedule
    };
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/book_slot] response:', JSON.stringify(response, null, 2));
    }
    
    return res.json(response);
  } catch (e) {
    console.error('book_slot error', e);
    
    let errorResult;
    if (String(e).includes('missing refresh token')) {
      errorResult = { ok: false, error: 'client_not_linked' };
    } else {
      errorResult = { ok: false, error: 'unknown_error' };
    }
    
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/book_slot] error response:', JSON.stringify(errorResult, null, 2));
    }
    
    if (String(e).includes('missing refresh token')) {
      return res.status(400).json(errorResult);
    }
    return res.status(500).json(errorResult);
  }
});




// ───────────────────────── Ops ─────────────────────────────
app.get('/health', (_, res) => res.json({ ok:true, time: new Date().toISOString() }));

app.get('/env-check', (_, res) => {
  const mask = v => v ? v.slice(0,4) + '...' + v.slice(-4) : 'MISSING';
  res.json({
    APP_SECRET: !!process.env.APP_SECRET,
    TZ: process.env.TZ,
    TWILIO_ACCOUNT_SID: mask(process.env.TWILIO_ACCOUNT_SID),
    TWILIO_FROM_NUMBER: process.env.TWILIO_FROM_NUMBER || 'MISSING',
    AIRTABLE_BASE_ID: process.env.AIRTABLE_BASE_ID || 'MISSING',
    AIRTABLE_API_KEY: mask(process.env.AIRTABLE_API_KEY),
    GOOGLE_CLIENT_ID: (process.env.GOOGLE_CLIENT_ID||'').split('.').pop() ? 'SET' : 'MISSING',
    GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI || 'MISSING',
    VAPI_ASSISTANT_ID: process.env.VAPI_ASSISTANT_ID || 'MISSING',
    VAPI_API_KEY: mask(process.env.VAPI_API_KEY),
    VAPI_CALL_URL: process.env.VAPI_CALL_URL || 'MISSING',
    VAPI_PHONE_NUMBER_ID: process.env.VAPI_PHONE_NUMBER_ID || 'MISSING'
  });
});

app.get('/debug/airtable-test', async (_, res) => {
  try {
    const rec = await tblLeads.create({
      fields: {
        [FIELD.leads.id]: `debug_${Date.now()}`,
        [FIELD.leads.status]: 'Pending'
      }
    });
    res.json({ ok: true, id: rec.id });
  } catch (e) {
    console.error('airtable-test error', e);
    res.status(500).json({ ok: false, error: String(e), details: e });
  }
});

// ───────────────────────── Escalation Endpoints ─────────────────────────────

/**
 * POST /escalation/process-reminders
 * 
 * Process escalation reminders for pending urgent/danger leads.
 * Should be called periodically (e.g., via cron job every 5 minutes).
 * Requires APP_SECRET authentication.
 */
app.post('/escalation/process-reminders', requireSecret, async (req, res) => {
  try {
    await processEscalationReminders();
    res.json({ ok: true, processed: true });
  } catch (e) {
    console.error('/escalation/process-reminders error:', e);
    res.status(500).json({ ok: false, error: 'processing_failed' });
  }
});

/**
 * POST /urgent-ring-handler
 * 
 * Twilio callback for urgent ring calls.
 * This endpoint receives the call and immediately hangs up (single ring).
 */
app.post('/urgent-ring-handler', (req, res) => {
  const vr = new Twiml.VoiceResponse();
  // Hang up immediately - this is just a single ring notification
  vr.hangup();
  res.type('text/xml').send(vr.toString());
});

// Health check and root routes
app.get('/', (req, res) => {
  res.status(200).send('Futureworx app domain is live ✅');
});

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});


app.listen(PORT, () => console.log(`Server listening on :${PORT}`));
