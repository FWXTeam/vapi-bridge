import fetch from 'node-fetch';

const ACK_TOKENS = new Set(['1', 'ok', 'okay', 'ack', 'ac', 'ak']);

function normalizeAckToken(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw.replace(/[^a-z0-9]/g, '');
}

export function registerVoiceRoutes(app, deps) {
  const {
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
    TEXT_RESCHEDULE_CUTOFF_HOURS,
    PORT,
    APP_SECRET,
    TWILIO_FROM_NUMBER
  } = deps;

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
  app.post('/fallback', async (req, res) => {
    try {
      // 1) Pull basics
      const toDid = req.body.To;        // +1...
      const callSid = req.body.CallSid;
      const from = req.body.From;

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
      const to = req.body.To;    // Source DID for inbound SMS
      const body = (req.body.Body || '').trim();

      // Handle "R" reschedule request (case-insensitive)
      if (body.toLowerCase() === 'r') {
        // Find client by DID
        let client;
        try {
          client = await findClientByDid(to);
        } catch (e) {
          console.error('/sms: client lookup failed for DID', to, e);
          await sendSms(from, "We don't see an appointment on file. Call this number and we'll help you get scheduled.", TWILIO_FROM_NUMBER);
          return res.type('text/xml').send('<Response/>');
        }
        const notifyFromNumber = getNotifyFromNumber(client.fields);

        // Find upcoming appointment
        const appointmentData = await findUpcomingAppointment(from);

        if (!appointmentData) {
          await sendSms(from, "We don't see an appointment on file. Call this number and we'll help you get scheduled.", notifyFromNumber);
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
            await sendSms(from, "We're having trouble finding available times right now. Please call this number and we'll help you reschedule.", notifyFromNumber);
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

          await sendSms(from, menuMsg, notifyFromNumber);
          return res.type('text/xml').send('<Response/>');
        }
        // Case B: hoursUntilStart < TEXT_RESCHEDULE_CUTOFF_HOURS → redirect to call
        else {
          await sendSms(from, "Because your visit is coming up soon, we need to talk to our scheduling line to reschedule. Please call this number and we'll help you pick a new time.", notifyFromNumber);
          return res.type('text/xml').send('<Response/>');
        }
      }

      // Handle menu responses (1, 2, or 3)
      const menuChoice = body.match(/^[123]$/);
      if (menuChoice && global.smsRescheduleOptions) {
        const rescheduleData = global.smsRescheduleOptions.get(from);

        if (!rescheduleData || Date.now() > rescheduleData.expiresAt) {
          await sendSms(from, "That reschedule request has expired. Please text 'R' again to start over.", notifyFromNumber);
          global.smsRescheduleOptions.delete(from);
          return res.type('text/xml').send('<Response/>');
        }

        const choiceNum = parseInt(menuChoice[0]);
        const chosenOption = rescheduleData.options.find(opt => opt.id === choiceNum);

        if (!chosenOption) {
          await sendSms(from, "Invalid choice. Please text 'R' to start over.", notifyFromNumber);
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
          const hoursUntilStart = (new Date(chosenOption.startISO) - new Date()) / (1000 * 60 * 60);
          const confirmMsg = formatCustomerConfirmationSms(
            businessName,
            dayText,
            windowFormatted,
            true,
            hoursUntilStart,
            36,
            24
          );
          await sendSms(from, confirmMsg, notifyFromNumber);

          // Clean up
          global.smsRescheduleOptions.delete(from);
        } catch (e) {
          console.error('/sms: reschedule error', e);
          await sendSms(from, "We're having trouble updating your appointment. Please call this number and we'll help you.", notifyFromNumber);
          global.smsRescheduleOptions.delete(from);
        }

        return res.type('text/xml').send('<Response/>');
      }

      // Handle ACK replies (for escalation)
      const ackToken = normalizeAckToken(body);
      const ackCode = String(body || '').replace(/\D/g, '').trim();
      if (ackCode && ackCode.length >= 4 && ackCode.length <= 6) {
        try {
          const client = await findClientByDid(to);
          const clientId = client.id;
          const clientFields = client.fields;
          const notifyFromNumber = getNotifyFromNumber(clientFields);

          const firstToNotify = normalizePhone(clientFields[FIELD.clients.firstToNotify] || '');
          const backupToNotify = normalizePhone(clientFields[FIELD.clients.backupToNotify] || '');
          const afterHoursContact = normalizePhone(clientFields[FIELD.clients.afterHoursContact] || '');
          const fromNormalized = normalizePhone(from);

          const isFromNotifiedPhone = (firstToNotify && fromNormalized === firstToNotify) ||
                                       (backupToNotify && fromNormalized === backupToNotify) ||
                                       (afterHoursContact && fromNormalized === afterHoursContact);

          if (!isFromNotifiedPhone) {
            console.warn('/sms: ACK code received from non-notified phone', {
              from,
              fromNormalized,
              firstToNotify,
              backupToNotify,
              afterHoursContact
            });
            return res.type('text/xml').send('<Response/>');
          }

          const formula = `AND({${FIELD.leads.client}}='${clientId}', {${FIELD.leads.urgentIncidentStatus}}='PENDING', {${FIELD.leads.urgentAckToken}}='${ackCode}')`;
          const leads = await tblLeads.select({ filterByFormula: formula, maxRecords: 1 }).all();
          if (leads.length > 0) {
            const lead = leads[0];
            await processAckReply(from, lead.id);
            await sendSms(from, `ACK received for incident ${ackCode}. Escalation stopped.`, notifyFromNumber, { includeOptOut: false });
          }
        } catch (e) {
          console.error('/sms: ACK code processing error', e);
        }
        return res.type('text/xml').send('<Response/>');
      }

      if (ACK_TOKENS.has(ackToken)) {
        try {
          // Find client by DID
          const client = await findClientByDid(to);
          const clientId = client.id;
          const clientFields = client.fields;
          const notifyFromNumber = getNotifyFromNumber(clientFields);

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
          const formula = `AND({${FIELD.leads.client}}='${clientId}', {${FIELD.leads.urgentIncidentStatus}}='PENDING', OR({${FIELD.leads.priority}}='URGENT', {${FIELD.leads.priority}}='DANGER'))`;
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
            await sendSms(from, 'ACK received. Escalation stopped.', notifyFromNumber, { includeOptOut: false });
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
}

