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

// ─────────────────────────── APP ───────────────────────────
const app = express();
app.use(cors());
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json({ limit: '1mb' }));
app.use(morgan('tiny'));

// ───────────────────── Airtable: 2 tables ──────────────────
const base = new Airtable({ apiKey: AIRTABLE_API_KEY }).base(AIRTABLE_BASE_ID);
const tblClients = base('Clients');
const tblLeads   = base('Leads Ledger');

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


// Field map — matches your screenshots exactly
export const FIELD = {
  clients: {
    clientId:        'Client ID',
    name:            'Business Name',
    dids:            'Front Door DIDs',        // comma list of +1…
    owner:           'Business Phone',         // owner/office phone
    email:           'Business Email',
    primaryContact:  'Primary Contact',
    zips:            'Service ZIPS',
    hours:           'Business Hours',
    routing:         'Ring First?',            // "AI First" | "Ring First"
    timeout:         'Ring Timeout (sec)',
    screen:          'Screen Owner?',
    style:           'Booking Style',          // "Windows" | "Exact Time"
    windows:         'Windows',                // 9-11, 12-2, 3-5
    cal:             'Calendar ID',
    voice:           'Voice',
    routingSchedule: 'Routing Schedule (JSON)',
    notes:           'Notes',
    onboarding:      'Onboarding Form Link',
    googleRefresh:   'Google Refresh Token', 
    timeZone:        'Time Zone'   
  },

  leads: {
    id:          'Lead ID',
    client:      'Business (Client)',         // Linked record → Clients
    caller:      'Caller Number',
    name:        'Caller Name',
    address:     'Service Address',
    job:         'Service Type',
    jobNorm:     'Job Type (normalized)',
    slot:        'Slot',
    desc:        'Description',
    transcript:  'Transcript',
    status:      'Status',                    // CONFIRMED | PENDING | RESCHEDULE | CANCELLED | NO-SHOW 
    tags:        'Tags (AI Keywords)',
    recording:   'Recording URL',
    createdAt:   'Created At',
    sourceDid:   'Source DID',                 // Twilio DID called (req.body.To)
    callId:      'Call ID',
  }
};

// ── GOOGLE CALENDAR (OAuth2 per client) ───────────────────
function makeOAuthClient() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}
function calendarForClient(clientFields) {
  const refresh = clientFields[FIELD.clients.googleRefresh];
  if (!refresh) throw new Error('Client not linked to Google (missing refresh token)');
  const oauth2 = makeOAuthClient();
  oauth2.setCredentials({ refresh_token: refresh });
  return google.calendar({ version: 'v3', auth: oauth2 });
}

// ─────────────────────── Helpers ───────────────────────────
const TAXONOMY = ['Estimate/Inspection','Leak Repair','Full Replacement','Gutters/Downspouts','Emergency Tarp'];

// ----------------------------------------------------------
// In-memory map: Vapi callId -> { clientId, toDid, fromNumber }
// ----------------------------------------------------------
const CALL_CONTEXT_TTL_MS = 60 * 60 * 1000; // 1 hour, just to avoid leaks

const callContext = new Map();

/**
 * Save context for a Vapi call.
 * callId is the UUID-ish string from msg.call.id.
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
 * Shared scheduling brain.
 *
 * Given:
 *  - a Google Calendar client (gcal),
 *  - a calendar id (calId),
 *  - and some options (style, preferred window, specific date, etc.),
 *
 * it finds the first available time window that fits the rules.
 *
 * It DOES NOT:
 *  - create events
 *  - send SMS
 *  - touch Airtable
 *
 * It only thinks and returns a slot.
 */
async function findFirstAvailableSlot({
  gcal,
  calId,
  style = 'windows',        // for now we only support "windows"
  preferredWindow = null,   // e.g. "9-11", "12-2", "3-5"
  forDate = null,           // "YYYY-MM-DD" if the caller chooses a specific day (optional, untrusted hint)
  todayIso = null,          // "YYYY-MM-DD" canonical "today" from call context
  timeZone = 'America/New_York', // timezone for date calculations
  currentYear = null,       // current year for sanity checks
  maxDaysAhead = 7,         // how far ahead to search
  minBufferMinutes = 120    // how many minutes from now to allow same-day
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
      try {
        fb = await gcal.freebusy.query({
          requestBody: {
            timeMin: startISO,
            timeMax: endISO,
            items: [{ id: calId }]
          }
        });
      } catch (e) {
        console.error('findFirstAvailableSlot: freebusy error', e);
        return { ok: false, error: 'calendar_freebusy_error' };
      }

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

  return {
    ok: true,
    slot: {
      window: chosen.window,
      startISO: chosen.startISO,
      endISO: chosen.endISO,
      day_text: dayText,
      for_date: forDateIso,
      dayOffset: chosen.dayOffset ?? 0
    }
  };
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

function normalizePhone(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';

  // Basic US-focused normalization for now
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;

  // Fallback: if original already had +, keep it; else prefix +
  const trimmed = String(raw).trim();
  if (trimmed.startsWith('+')) return trimmed;
  return `+${digits}`;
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


async function sendSms(to, body, fromNumber) {
  console.log('sendSms called with:', { to, body, fromNumber });

  if (!to) {
    console.log('sendSms: no "to" provided, skipping Twilio call');
    return;
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const params = new URLSearchParams({
    To: to,
    Body: `${body}\nReply STOP to opt out.`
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
    console.error('SMS failed:', txt);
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

    const vars = {
      business_name: asStr(f[FIELD.clients.name]),
      voice: asStr(f[FIELD.clients.voice] || 'friendly, concise'),
      service_zips: joinCsv(parseMulti(f[FIELD.clients.zips])),
      booking_style: asStr((f[FIELD.clients.style] || 'Windows')).toLowerCase(),
      windows: joinCsv(parseMulti(f[FIELD.clients.windows])),
      calendar_id: asStr(f[FIELD.clients.cal]),
      owner_phone: asStr(f[FIELD.clients.owner]),
      business_hours: asStr(f[FIELD.clients.hours] || ''),
      notes: asStr(f[FIELD.clients.notes] || ''),
      taxonomy: asStr(TAXONOMY.join(', ')),
      client_id: client.id,
      to_did: toDid,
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



// /sms — simple logger for now
app.post('/sms', async (req, res) => {
  try {
    const from = req.body.From;
    const to   = req.body.To;   // Source DID for inbound SMS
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
  res.type('text/xml').send('<Response/>');
});



app.post('/vapi/assistant', async (req, res) => {
  try {
    console.log('VAPI INBOUND:', JSON.stringify(req.body, null, 2));

    const msg = req.body?.message || {};
    const type = msg.type;

    // Only route assistant-request; ack everything else.
    if (type !== 'assistant-request') {
      return res.json({ ok: true });
    }

    // Vapi's unique call id (this is the one from your logs: "019aefea-...")
    const vapiCallId = msg.call?.id || null;

    // DID Vapi is using (your BYO number)
    const toDid = msg.phoneNumber?.number || null;   // "+18556088281"
    // Caller
    const fromNumber = msg.customer?.number || null; // "+14196019792"

    console.log('DID + From for routing:', { toDid, fromNumber, vapiCallId });

    if (!toDid) {
      console.error('No DID found on inbound assistant-request');
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: {
          error: 'no_did',
          from: fromNumber,
          call_id: vapiCallId
        }
      });
    }

    // Find the client based on DID
    let client;
    try {
      client = await findClientByDid(toDid);
    } catch (err) {
      console.warn('No client found for DID', toDid, err.message);
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: {
          noClientForDid: toDid,
          from: fromNumber,
          call_id: vapiCallId
        }
      });
    }

    const f = client.fields;

    // Let the assistant SEE today's date + year
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10); // "YYYY-MM-DD"
    const currentYear = now.getFullYear();

    // Build variables for the Vapi assistant
    const vars = {
      business_name: asStr(f[FIELD.clients.name]),
      voice: asStr(f[FIELD.clients.voice] || 'friendly, concise'),
      service_zips: joinCsv(parseMulti(f[FIELD.clients.zips])),
      booking_style: asStr((f[FIELD.clients.style] || 'Windows')).toLowerCase(),
      windows: joinCsv(parseMulti(f[FIELD.clients.windows])),
      calendar_id: asStr(f[FIELD.clients.cal]),
      owner_phone: asStr(f[FIELD.clients.owner]),
      business_hours: asStr(f[FIELD.clients.hours] || ''),
      notes: asStr(f[FIELD.clients.notes] || ''),
      taxonomy: asStr(TAXONOMY.join(', ')),

      client_id: client.id,
      to_did: toDid,

      // Call context
      call_id: vapiCallId || '',
      caller_phone: asStr(fromNumber || ''),

      // NEW: date helpers the model can use
      today_iso: todayIso,              // e.g. "2025-12-09"
      current_year: String(currentYear) // e.g. "2025"
    };

    console.log('VAPI VARS OUT:', vars);

    // Store context so tools can later resolve strictly by call_id
    if (vapiCallId) {
      setCallContext(vapiCallId, {
        clientId: client.id,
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

    const oauth2 = makeOAuthClient();
    const scopes = ['https://www.googleapis.com/auth/calendar'];
    const url = oauth2.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: scopes,
      state: JSON.stringify({ client_id: clientId })
    });
    res.redirect(url);
  } catch (e) {
    console.error('/oauth/start', e);
    res.status(500).send('oauth start failed');
  }
});

// Google redirect URI
app.get('/oauth/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    const parsed = state ? JSON.parse(state) : {};
    const clientId = parsed.client_id;
    if (!code || !clientId) return res.status(400).send('missing code or client_id');

    const oauth2 = makeOAuthClient();
    const { tokens } = await oauth2.getToken(code);
    const refresh = tokens.refresh_token;

    if (!refresh) {
      return res
        .status(400)
        .send('No refresh_token returned. Try again with prompt=consent & offline access, or remove prior app access in Google Account → Security → Third-party access.');
    }

    await tblClients.update(clientId, { [FIELD.clients.googleRefresh]: refresh });
    res.send('Google connected ✅ — you can close this tab.');
  } catch (e) {
    console.error('/oauth/callback', e);
    res.status(500).send('oauth callback failed');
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
  try {
    const { to, body } = req.body || {};
    await sendSms(to, body);
    res.json({ ok: true });
  } catch (e) {
    console.error('send_sms error', e);
    res.status(500).json({ ok:false });
  }
});

app.post('/tool/log_lead', requireSecret, async (req, res) => {
  try {
    const p = req.body || {};
    console.log('log_lead payload:', JSON.stringify(p, null, 2));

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
      return res.status(400).json({ ok: false, error: 'client_not_found' });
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

    const fields = {
      [FIELD.leads.id]:        leadId,
      [FIELD.leads.client]:    [client.id],
      [FIELD.leads.caller]:    phone || rawPhone || '',
      [FIELD.leads.name]:      p.name || '',
      [FIELD.leads.address]:   p.address || '',
      [FIELD.leads.job]:       p.job || '',
      [FIELD.leads.jobNorm]:   jobNorm,
      [FIELD.leads.slot]:      p.slot || '',
      [FIELD.leads.desc]:      p.description || '',
      [FIELD.leads.status]:    'Pending',
      [FIELD.leads.tags]:      Array.isArray(p.tags) ? p.tags : undefined,
      [FIELD.leads.sourceDid]: toDid || ''
    };

    if (FIELD.leads.source && p.source) {
      fields[FIELD.leads.source] = p.source; // e.g. "Call"
    }
    if (FIELD.leads.callId && p.call_id) {
      fields[FIELD.leads.callId] = p.call_id;
    }
    if (FIELD.leads.transcript && p.transcript_url) {
      fields[FIELD.leads.transcript] = p.transcript_url;
    }
    if (FIELD.leads.recording && p.recording_url) {
      fields[FIELD.leads.recording] = p.recording_url;
    }

    // -----------------------------
    // Create the lead in Airtable
    // -----------------------------
    let created;
    try {
      created = await tblLeads.create(fields);
    } catch (e) {
      console.error('log_lead Airtable error', e);
      return res.status(500).json({ ok: false, error: 'airtable_error' });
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
    const p = req.body || {};
    console.log('check_availability payload:', JSON.stringify(p, null, 2));

    // -----------------------------
    // Resolve client strictly by call_id -> context
    // -----------------------------
    const callId = p.call_id || p.callId || null;
    if (!callId) {
      console.warn('check_availability: missing call_id in payload');
      return res.status(400).json({ ok: false, error: 'missing_call_id' });
    }

    const ctx = getCallContext(callId);
    if (!ctx) {
      console.warn('check_availability: no call context for', callId);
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
      console.warn('check_availability: context missing toDid', ctx);
      return res.status(400).json({ ok: false, error: 'missing_did' });
    }

    // -----------------------------
    // Look up client by DID (same pattern as book_slot/log_lead)
    // -----------------------------
    let client;
    try {
      console.log('check_availability: resolving client from call context (DID)', toDid);
      client = await findClientByDid(toDid);

      // Optional sanity check: log mismatch if Airtable ID != ctxClientId
      if (ctxClientId && client.id !== ctxClientId) {
        console.warn(
          'check_availability: context clientId vs Airtable mismatch',
          ctxClientId,
          client.id
        );
      }
    } catch (err) {
      console.error('check_availability: client lookup failed', err);
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    if (!client) {
      console.warn('check_availability: client not found after lookup');
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    const f = client.fields;
    const calId = f[FIELD.clients.cal];
    if (!calId) {
      console.warn('check_availability: client has no calendar_id');
      return res.status(400).json({ ok: false, error: 'missing_calendar_id' });
    }

    const gcal = calendarForClient(f); // OAuth calendar client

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
    console.log('check_availability: baseTodayIso resolved as', baseTodayIso);

    // Get timezone from client or use default
    const clientTz =
      (f[FIELD.clients.timeZone] && String(f[FIELD.clients.timeZone]).trim()) ||
      TZ; // fall back to env default if missing

    // Get current year from context or calculate
    const currentYear = ctxCurrentYear ? Number(ctxCurrentYear) : new Date().getFullYear();

    // Helper that calls the shared brain with a particular base date
    async function callBrain(forDate) {
      const payload = {
        gcal,
        calId,
        style,
        preferredWindow,
        forDate: forDate || null,
        todayIso: baseTodayIso,
        timeZone: clientTz,
        currentYear: currentYear,
        // maxDaysAhead & minBufferMinutes stay inside the brain
      };
      console.log('check_availability -> findFirstAvailableSlot:', payload);
      return findFirstAvailableSlot(payload);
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
          '— trying tomorrow'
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
        return res.status(409).json({ ok: false, error: 'no_slots' });
      }

      if (errorCode === 'unsupported_style') {
        return res.status(400).json(result);
      }

      if (errorCode === 'calendar_freebusy_error') {
        return res.status(502).json(result);
      }

      console.error('check_availability: brain returned error', result);
      return res.status(500).json(result || { ok: false, error: 'unknown_error' });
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
    console.error('check_availability error', err);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});




// Book Slot – pure "commit this exact slot" (no searching here)
app.post('/tool/book_slot', requireSecret, async (req, res) => {
  try {
    const p = req.body || {};
    console.log('book_slot payload:', JSON.stringify(p, null, 2));

    // Require a short job description before booking
    if (!p.job) {
      return res.status(400).json({ ok: false, error: 'missing_job' });
    }

    // -----------------------------
    // Resolve client strictly by call_id -> context
    // -----------------------------
    const callId = p.call_id || p.callId || null;
    if (!callId) {
      console.warn('book_slot: missing call_id in payload');
      return res.status(400).json({ ok: false, error: 'missing_call_id' });
    }

    const ctx = getCallContext(callId);
    if (!ctx) {
      console.warn('book_slot: no call context for call_id', callId);
      return res.status(400).json({ ok: false, error: 'call_context_not_found' });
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
      console.log('book_slot: resolving client from call context (DID)', toDid);
      client = await findClientByDid(toDid);

      // Optional sanity check: log mismatch if Airtable ID != ctxClientId
      if (ctxClientId && client.id !== ctxClientId) {
        console.warn(
          'book_slot: context clientId vs Airtable mismatch',
          ctxClientId,
          client.id
        );
      }
    } catch (err) {
      console.error('book_slot: client lookup failed', err);
      return res.status(400).json({ ok: false, error: 'client_not_found' });
    }

    if (!client) {
      console.warn('book_slot: client not found after lookup');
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

    const gcal = calendarForClient(f); // OAuth calendar client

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

    const slotResult = await findFirstAvailableSlot({
      gcal,
      calId,
      style,
      preferredWindow,
      forDate,
      todayIso: baseTodayIso,
      timeZone: clientTz,
      currentYear,
    });

    // -----------------------------
    // Handle slot computation result
    // -----------------------------
    if (!slotResult || !slotResult.ok || !slotResult.slot) {
      console.warn('book_slot: no slot found for window/date', {
        preferredWindow,
        forDate,
        error: slotResult?.error
      });
      return res.json({
        ok: false,
        error: 'no_slot_found_for_window',
        message: 'No available slot was found for that window/date. Please call check_availability again to find the next available time and confirm it with the caller.'
      });
    }

    const slot = slotResult.slot;
    console.log('book_slot: slot found', {
      window: slot.window,
      startISO: slot.startISO,
      endISO: slot.endISO,
      day_text: slot.day_text,
      for_date: slot.for_date
    });

    // Extract slot fields
    const startISO = slot.startISO;
    const endISO = slot.endISO;
    const winLabel = slot.window;
    const dayText = slot.day_text;
    const slotForDate = slot.for_date || forDate;

    const booked = {
      startISO,
      endISO,
      winLabel,
      forDate: slotForDate
    };

    // -----------------------------
    // Create or UPDATE the calendar event
    // -----------------------------
    const rawPhone = p.phone || '';
    const phone = normalizePhone(rawPhone);

    const humanSummary = `Booked ${booked.winLabel} on ${dayText}`;

    const isReschedule = !!ctxBookedEventId;
    let eventId = ctxBookedEventId || null;

    const requestBody = {
      summary: `${p.name || 'Unknown'} – ${p.address || ''} – ${p.job || ''}`,
      description: [
        `Phone: ${phone || rawPhone || ''}`,
        p.description ? `Notes: ${p.description}` : ''
      ]
        .filter(Boolean)
        .join('\n'),
      start: { dateTime: booked.startISO, timeZone: clientTz },
      end:   { dateTime: booked.endISO,   timeZone: clientTz }
    };

    let ev;
    try {
      if (isReschedule && eventId) {
        console.log('Updating GCal event', {
          calId,
          eventId,
          startISO: booked.startISO,
          endISO: booked.endISO,
          name: p.name,
          address: p.address,
          job: p.job
        });

        ev = await gcal.events.update({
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
          job: p.job
        });

        ev = await gcal.events.insert({
          calendarId: calId,
          requestBody
        });
      }
    } catch (e) {
      console.error('gcal events.insert/update error', e);
      return res.status(500).json({ ok: false, error: 'calendar_insert_error' });
    }

    if (!ev || !ev.data || !ev.data.id) {
      console.error('gcal events.* returned no event id', ev);
      return res.status(500).json({ ok: false, error: 'calendar_no_event_id' });
    }

    eventId = ev.data.id;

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

      const ownerPhone = normalizePhone(f[FIELD.clients.owner] || '');

      const ownerMsg = isReschedule
        ? `Updated booking: ${p.name || ''}, ${phone || rawPhone || ''}, ${
            p.address || ''
          }. ${humanSummary}`
        : `New booking: ${p.name || ''}, ${phone || rawPhone || ''}, ${
            p.address || ''
          }. ${humanSummary}`;

      const customerMsg = isReschedule
        ? `${f[FIELD.clients.name]}: Your booking has been updated. ${humanSummary}. See you then.`
        : `${f[FIELD.clients.name]}: You're booked. ${humanSummary}. See you then.`;

      await sendSms(ownerPhone, ownerMsg, fromDid);
      if (phone) {
        await sendSms(phone, customerMsg, fromDid);
      }

      const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);

      const fields = {
        [FIELD.leads.id]: eventId,
        [FIELD.leads.client]: [clientId],
        [FIELD.leads.caller]: phone || rawPhone || '',
        [FIELD.leads.name]: p.name || '',
        [FIELD.leads.address]: p.address || '',
        [FIELD.leads.job]: p.job || '',
        [FIELD.leads.jobNorm]: jobNorm,
        [FIELD.leads.slot]: humanSummary,
        [FIELD.leads.desc]: p.description || '',
        [FIELD.leads.status]: 'Confirmed',
        [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
        [FIELD.leads.sourceDid]: did || ''
      };

      if (FIELD.leads.source && p.source) {
        fields[FIELD.leads.source] = p.source;
      }
      if (FIELD.leads.callId && p.call_id) {
        fields[FIELD.leads.callId] = p.call_id;
      }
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

      if (existing.length) {
        await tblLeads.update(existing[0].id, fields);
      } else {
        await tblLeads.create(fields);
      }
    } catch (logErr) {
      console.error('book_slot post-booking log error', logErr);
      // booking is on calendar already; don't change response
    }

    return res.json({
      ok: true,
      event_id: eventId,
      slot: {
        startISO: booked.startISO,
        endISO: booked.endISO,
        window: booked.winLabel,
        for_date: booked.forDate,
        day_text: dayText
      },
      summary: humanSummary,
      rescheduled: isReschedule
    });
  } catch (e) {
    console.error('book_slot error', e);
    if (String(e).includes('missing refresh token')) {
      return res.status(400).json({ ok: false, error: 'client_not_linked' });
    }
    return res.status(500).json({ ok: false, error: 'unknown_error' });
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


app.listen(PORT, () => console.log(`Server listening on :${PORT}`));
