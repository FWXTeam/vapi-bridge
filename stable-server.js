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
    googleRefresh:   'Google Refresh Token'    // <— add this column (Long text)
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

    // We only need to do routing on "assistant-request"
    if (type !== 'assistant-request') {
      // Just ack the other webhook types so Vapi doesn't complain
      return res.json({ ok: true });
    }

    // DID that Twilio dialed (your BYO number)
    const toDid = msg.phoneNumber?.number;       // "+18556088281"
    // Caller
    const fromNumber = msg.customer?.number;     // "+14196019792"

    console.log('DID + From for routing:', { toDid, fromNumber });

    if (!toDid) {
      console.error('No DID found on inbound assistant-request');
      // Fall back: pick default assistant with no client-specific vars
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: { error: 'no_did', from: fromNumber }
      });
    }

    // Reuse your existing helper — this is the line that was throwing
    let client;
    try {
      client = await findClientByDid(toDid);
    } catch (err) {
      console.warn('No client found for DID', toDid, err.message);
      // Still start the assistant, just without per-client vars
      return res.json({
        assistantId: process.env.VAPI_ASSISTANT_ID,
        assistantOverrides: {},
        metadata: { noClientForDid: toDid, from: fromNumber }
      });
    }

    const f = client.fields;

    // Reuse the same var-building logic you had in /fallback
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

    console.log('VAPI VARS OUT:', vars);

    return res.json({
      assistantId: process.env.VAPI_ASSISTANT_ID,
      assistantOverrides: {
        variableValues: vars
      },
      metadata: {
        client_id: client.id,
        toDid,
        from: fromNumber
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

    // Check for force_reauth parameter - if true, delete stored refresh token
    const forceReauth = req.query.force_reauth === 'true';
    if (forceReauth) {
      // Clear the stored refresh token to force full re-consent
      await tblClients.update(clientId, {
        [FIELD.clients.googleRefresh]: null
      });
      console.log('force_reauth=true: Cleared stored refresh token for client', { clientId });
    }

    const oauth2 = makeOAuthClient();
    // Request only minimal calendar scopes needed for events and freebusy
    const scopes = [
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.events.freebusy'
    ];
    const url = oauth2.generateAuthUrl({
      access_type: 'offline',
      include_granted_scopes: false, // Disable incremental scopes
      prompt: forceReauth ? 'consent' : 'consent', // Force consent when force_reauth is true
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
    const scopes = tokens.scope || '';

    if (!refresh) {
      return res
        .status(400)
        .send('No refresh_token returned. Try again with prompt=consent & offline access, or remove prior app access in Google Account → Security → Third-party access.');
    }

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

// Log Lead (tool)
app.post('/tool/log_lead', requireSecret, async (req, res) => {
  try {
    const p = req.body || {};

    // Pull out basics
    const clientId = p.client_id;
    const rawPhone = p.caller_number || p.phone || '';

    // Basic validation: we only want to log "real" leads
    if (!clientId)  return res.status(400).json({ ok: false, error: 'missing client_id' });
    if (!rawPhone)  return res.status(400).json({ ok: false, error: 'missing phone' });
    if (!p.name)    return res.status(400).json({ ok: false, error: 'missing name' });
    if (!p.address) return res.status(400).json({ ok: false, error: 'missing address' });
    if (!p.job)     return res.status(400).json({ ok: false, error: 'missing job' });

    // Normalize phone once
    const phone = normalizePhone(rawPhone);

    // Sanitize call_id so we don't store "metadata.callSid" or templating junk
    const rawCallId = p.call_id;
    const callId =
      rawCallId && !/metadata\.callSid|{{|}}/i.test(rawCallId)
        ? rawCallId
        : null;

    // Idempotency: if we already have a row with this Call ID, don't create another
    if (callId && FIELD.leads.callId) {
      const formula = `{${FIELD.leads.callId}} = '${callId.replace(/'/g, "\\'")}'`;
      const existing = await tblLeads.select({
        filterByFormula: formula,
        maxRecords: 1
      }).all();

      if (existing.length) {
        return res.json({ ok: true, id: existing[0].id, duplicate: true });
      }
    }

    // Normalize job type if we have it
    const jobNorm =
      p.job_normalized || (p.job ? normalizeJob(p.job, p.tags || []) : undefined);

    // Build Airtable fields
    const fields = {
      [FIELD.leads.id]:       p.lead_id || `lead_${Date.now()}`,
      [FIELD.leads.client]:   [clientId],
      [FIELD.leads.caller]:   phone || rawPhone,
      [FIELD.leads.name]:     p.name || '',
      [FIELD.leads.address]:  p.address || '',
      [FIELD.leads.job]:      p.job || '',
      [FIELD.leads.jobNorm]:  jobNorm,
      [FIELD.leads.slot]:     p.slot || '',
      [FIELD.leads.desc]:     p.description || '',
      [FIELD.leads.transcript]: p.transcript_url || '',
      [FIELD.leads.status]:   p.status || 'Pending',   // <- make sure "Pending" exists in Airtable
      [FIELD.leads.tags]:     Array.isArray(p.tags) ? p.tags : undefined,
      [FIELD.leads.recording]: p.recording_url || '',
      [FIELD.leads.sourceDid]: p.source_did || ''
    };

    // Optional extras
    if (FIELD.leads.source && p.source) {
      fields[FIELD.leads.source] = p.source;   // e.g. "Call"
    }
    if (FIELD.leads.callId && callId) {
      fields[FIELD.leads.callId] = callId;     // only if it passed the sanity check
    }

    const rec = await tblLeads.create(fields);

    res.json({ ok: true, id: rec.id, duplicate: false });
  } catch (e) {
    console.error('log_lead error', e);
    res.status(500).json({ ok: false });
  }
});



// Book Slot (smart multi-day window search)
app.post('/tool/book_slot', requireSecret, async (req, res) => {
  try {
    const p = req.body || {};
    const clientId = p.client_id;
    if (!clientId) {
      return res.status(400).json({ ok: false, error: 'missing client_id' });
    }

    // Require a short job description before booking
    if (!p.job) {
     return res.status(400).json({ ok: false, error: 'missing_job' });
    }


    const rec = await tblClients.find(clientId);
    const f = rec.fields;

    const calId = f[FIELD.clients.cal];
    if (!calId) {
      return res.status(400).json({ ok: false, error: 'missing_calendar_id' });
    }

    const gcal = calendarForClient(f); // OAuth calendar client

    // -----------------------------
    // Decide window set + search horizon
    // -----------------------------
    const now = new Date();
    const style = (p.style || f[FIELD.clients.style] || 'Windows').toLowerCase();

    // Only "windows" style supported for smart search in this version
    if (style !== 'windows') {
      return res.status(400).json({ ok: false, error: 'only_windows_style_supported' });
    }

    const WINDOW_MAP = {
      '9-11': [9, 11], '9–11': [9, 11],
      '12-2': [12, 14], '12–2': [12, 14],
      '3-5': [15, 17], '3–5': [15, 17]
    };

    // Base window labels – you can later read this from {{windows}} / Airtable if you want
    const DEFAULT_WINDOWS = ['9-11', '12-2', '3-5'];

    // If the caller expressed a preference (p.window), try that first, then the others
    const pref = p.window && DEFAULT_WINDOWS.find(w => w === p.window || w.replace('–','-') === p.window);
    const windowsInOrder = pref
      ? [pref, ...DEFAULT_WINDOWS.filter(w => w !== pref)]
      : DEFAULT_WINDOWS.slice();

    const MIN_BUFFER_MINUTES = 120;  // 2 hours
    const MAX_DAYS_AHEAD = 7;        // search up to 7 days out

    // -----------------------------
    // Search for earliest available slot
    // -----------------------------
    let booked = null; // { startISO, endISO, winLabel, dayOffset }

    for (let dayOffset = 0; dayOffset <= MAX_DAYS_AHEAD && !booked; dayOffset++) {
      for (const winLabel of windowsInOrder) {
        const pick = WINDOW_MAP[winLabel] || WINDOW_MAP[winLabel.replace('–','-')];
        if (!pick) continue;

        const start = new Date(now);
        start.setDate(start.getDate() + dayOffset);
        start.setHours(pick[0], 0, 0, 0);

        const end = new Date(start);
        end.setHours(pick[1], 0, 0, 0);

        // Same-day buffer: don't book something that starts too soon
        if (dayOffset === 0) {
          const minutesUntilStart = (start - now) / (1000 * 60);
          if (minutesUntilStart < MIN_BUFFER_MINUTES) {
            continue;
          }
        }

        const startISO = start.toISOString();
        const endISO = end.toISOString();

        // Free/busy for this window on this day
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
          console.error('freebusy error', e);
          return res.status(500).json({ ok: false, error: 'calendar_freebusy_error' });
        }

        const busySlots = fb?.data?.calendars?.[calId]?.busy || [];
        if (busySlots.length === 0) {
          // Found a free slot
          booked = { startISO, endISO, winLabel, dayOffset };
          break;
        }
      }
    }

    if (!booked) {
      // No open windows in the search horizon
      return res.status(409).json({ ok: false, error: 'no_slots' });
    }

    // -----------------------------
    // Create calendar event at booked slot (source of truth)
    // -----------------------------
    const rawPhone = p.phone || '';
    const phone = normalizePhone(rawPhone);

    // Human-friendly day string
    const startDate = new Date(booked.startISO);
    const dayText = startDate.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric'
    });

    const humanSummary = `Booked ${booked.winLabel} on ${dayText}`;

    let ev;
    try {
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
        requestBody: {
          summary: `${p.name || 'Unknown'} – ${p.address || ''} – ${p.job || ''}`,
          description: [
            `Phone: ${phone || rawPhone || ''}`,
            p.description ? `Notes: ${p.description}` : ''
          ].filter(Boolean).join('\n'),
          start: { dateTime: booked.startISO, timeZone: TZ },
          end:   { dateTime: booked.endISO,   timeZone: TZ }
        }
      });
    } catch (e) {
      console.error('gcal events.insert error', e);
      return res.status(500).json({ ok: false, error: 'calendar_insert_error' });
    }

    if (!ev || !ev.data || !ev.data.id) {
      console.error('gcal events.insert returned no event id', ev);
      return res.status(500).json({ ok: false, error: 'calendar_no_event_id' });
    }

    const eventId = ev.data.id;

    // -----------------------------
    // Best-effort SMS + Airtable logging
    // -----------------------------
    try {
      // Decide FROM number (per-client DID)
      let fromDid = p.source_did;
      if (!fromDid) {
        const list = (f[FIELD.clients.dids] || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        if (list.length) fromDid = list[0];
      }
      if (!fromDid) {
        fromDid = TWILIO_FROM_NUMBER; // fallback
      }

      const ownerPhone = normalizePhone(f[FIELD.clients.owner] || '');

      // SMS notifications
      await sendSms(
        ownerPhone,
        `New booking: ${p.name || ''}, ${phone || rawPhone || ''}, ${p.address || ''}. ${humanSummary}`,
        fromDid
      );
      if (phone) {
        await sendSms(
          phone,
          `${f[FIELD.clients.name]}: You're booked. ${humanSummary}. See you then.`,
          fromDid
        );
      }

      // Normalize job type
      const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);

      // Build lead fields
      const fields = {
        [FIELD.leads.id]:        eventId,
        [FIELD.leads.client]:    [clientId],
        [FIELD.leads.caller]:    phone || rawPhone || '',
        [FIELD.leads.name]:      p.name || '',
        [FIELD.leads.address]:   p.address || '',
        [FIELD.leads.job]:       p.job || '',
        [FIELD.leads.jobNorm]:   jobNorm,
        [FIELD.leads.slot]:      humanSummary,
        [FIELD.leads.desc]:      p.description || '',
        [FIELD.leads.status]:    'Confirmed',
        [FIELD.leads.tags]:      Array.isArray(p.tags) ? p.tags : undefined,
        [FIELD.leads.sourceDid]: p.source_did || ''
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

      await tblLeads.create(fields);
    } catch (logErr) {
      console.error('book_slot post-booking log error', logErr);
      // booking is already on calendar; don't change response
    }

    // -----------------------------
    // Final response to Vapi (truth)
    // -----------------------------
    return res.json({
      ok: true,
      event_id: eventId,
      start: booked.startISO,
      end: booked.endISO,
      window: booked.winLabel,
      day_text: dayText,
      summary: humanSummary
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
