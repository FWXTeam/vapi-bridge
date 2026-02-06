import fetch from 'node-fetch';

export function registerToolRoutes(app, deps) {
  const {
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
  } = deps;

  function normalizeUrgencyLevel(value) {
    if (!value) return null;
    const normalized = String(value).trim().toUpperCase();
    if (normalized === 'URGENT' || normalized === 'DANGER') return normalized;
    return null;
  }

  function mergeUrgencyPriority(detected, explicit) {
    if (!explicit) return detected;
    if (!detected) return explicit;
    if (explicit === 'DANGER' && detected === 'URGENT') return 'DANGER';
    return detected;
  }

  function applyUrgencyOverrides({
    detectedPriority,
    explicitUrgency,
    jobType,
    window,
    style,
    job,
    description
  }) {
    let priority = mergeUrgencyPriority(detectedPriority, explicitUrgency);
    let enforcedBy = null;

    const combined = `${job || ''} ${description || ''}`.toLowerCase();
    const leakPattern = /(water.*coming.*in|water.*inside|active leak|leak|leaking|drip|dripping)/i;
    if (!priority && leakPattern.test(combined)) {
      priority = 'URGENT';
      enforcedBy = 'leak_language';
    }

    const jobTypeLower = String(jobType || '').toLowerCase();
    if (!priority && jobTypeLower && /(leak|tarp|emergency)/.test(jobTypeLower)) {
      priority = 'URGENT';
      enforcedBy = 'job_type';
    }

    const windowLower = String(window || '').toLowerCase();
    const styleLower = String(style || '').toLowerCase();
    if (!priority && (windowLower === 'earliest' || styleLower === 'earliest')) {
      priority = 'URGENT';
      enforcedBy = 'earliest_window';
    }

    if (enforcedBy) {
      console.log('[urgency_override]', { enforcedBy, priority, window, style, jobType });
    }

    return priority;
  }

  function formatSpokenWindow(windowLabel = '') {
    if (!windowLabel) return '';
    if (windowLabel.includes('between 9 and 11 in the morning')) return 'between 9 and 11 AM';
    if (windowLabel.includes('between 12 and 2 in the afternoon')) return 'between 12 and 2 PM';
    if (windowLabel.includes('between 3 and 5 in the afternoon')) return 'between 3 and 5 PM';
    return windowLabel.replace(' in the morning', ' AM').replace(' in the afternoon', ' PM');
  }

  function buildSpokenConfirmationWithToday({ dayText, windowLabel, forDate, todayIso }) {
    if (!dayText || !windowLabel) return null;
    const spokenWindow = formatSpokenWindow(windowLabel);
    const base = `${dayText} ${spokenWindow}`.trim();
    if (forDate && todayIso && forDate === todayIso) {
      return `Today (${dayText}) ${spokenWindow}`.trim();
    }
    return base;
  }

  // ───────────────────────── Tools ───────────────────────────

  // Send SMS (tool)
  app.post('/tool/send_sms', requireSecret, async (req, res) => {
    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/send_sms] request:', JSON.stringify(req.body, null, 2));
    }

    try {
      const p = getToolPayload(req.body);
      const candidateCallId = p.call_id || p.callId || null;
      const ctx = candidateCallId ? getCallContext(candidateCallId) : null;
      if (!ctx) {
        return res.status(400).json({ ok: false, error: 'call_context_not_found' });
      }

      const clientRecordId = ctx.clientRecordId;
      if (!clientRecordId) {
        return res.status(400).json({ ok: false, error: 'missing_client_id' });
      }

      const client = await tblClients.find(clientRecordId);
      const f = client.fields;
      // Model-provided "to" is ignored; use First-to-Notify fallback chain instead.
      const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
      const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
      const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');
      const fromNumber = getNotifyFromNumber(f);
      const normalizedFrom = fromNumber ? normalizePhone(fromNumber) : null;

      const candidates = [firstToNotify, backupToNotify, afterHoursContact].filter(Boolean);
      const to = candidates.find(phone => !normalizedFrom || normalizePhone(phone) !== normalizedFrom) || null;
      if (!to) {
        return res.status(400).json({ ok: false, error: 'no_notify_phone' });
      }

      await sendSms(to, p.body, fromNumber, { includeOptOut: false });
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
      const p = getToolPayload(req.body);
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
      const p = getToolPayload(req.body);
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

      if (call_id) {
        const ctx = getCallContext(call_id);
        if (ctx?.leadRecordId) {
          const lead = await tblLeads.find(ctx.leadRecordId);
          const currentDesc = lead.fields[FIELD.leads.accessNotes] || '';
          const timestamp = new Date().toISOString();
          const notePrefix = `[voice ${timestamp}]`;
          const newDesc = currentDesc
            ? `${currentDesc}\n${notePrefix} ${note}`
            : `${notePrefix} ${note}`;

          await tblLeads.update(ctx.leadRecordId, {
            [FIELD.leads.accessNotes]: newDesc.trim()
          });

          const response = {
            ok: true,
            type: 'note_saved',
            lead_id: ctx.leadRecordId
          };

          if (process.env.NODE_ENV !== 'production') {
            console.log('[tool/add_lead_note] response:', JSON.stringify(response, null, 2));
          }

          return res.json(response);
        }
      }

      if (!call_id || !getCallContext(call_id)?.leadRecordId) {
        const errorResult = {
          ok: false,
          error: 'missing_lead_record_id',
          message: 'lead_record_id missing from call context'
        };
        if (process.env.NODE_ENV !== 'production') {
          console.log('[tool/add_lead_note] error response:', JSON.stringify(errorResult, null, 2));
        }
        return res.status(400).json(errorResult);
      }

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
      const source = normalizeLeadSource(channel);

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

      const callId = p.call_id || null;
      const ctx = callId ? getCallContext(callId) : null;
      const leadRecordId = ctx?.leadRecordId || null;

      // Find or create lead (prefer pre-created lead record)
      let lead;
      let leadCreated = false;
      if (leadRecordId) {
        try {
          lead = await tblLeads.find(leadRecordId);
        } catch (e) {
          console.warn('api/appointments/update: lead_record_id not found, falling back', { leadRecordId, error: e });
        }
      }

      if (!lead) {
        const fullAddress = buildFullAddress(p.address, p.city, p.state, p.zip);
        const result = await findOrCreateLead(leadPhone, clientId, {
          [FIELD.leads.name]: p.name || '',
          [FIELD.leads.address]: fullAddress || '',
          [FIELD.leads.job]: p.job || '',
          ...(p.roof_age_text && { [FIELD.leads.roof_age_text]: p.roof_age_text }),
        });
        lead = result.lead;
        leadCreated = result.created;
        if (callId && lead?.id) {
          setCallContext(callId, {
            ...(ctx || {}),
            leadRecordId: lead.id
          });
        }
      }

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
        const zip = p.zip || '';
        const job = lead.fields[FIELD.leads.job] || p.job || '';
        const jobNorm = lead.fields[FIELD.leads.jobNorm] || p.job_normalized || '';

        const allowedStates = parseMulti(clientFields[FIELD.clients.allowedStates] || '');
        const singleAllowedState = getSingleAllowedState(allowedStates);

        const city = p.city || '';
        const state = p.state || singleAllowedState;
        const parsedAddr = parseAddress(address, zip);
        const displayAddress = formatDisplayAddress(
          address,
          city || parsedAddr.city,
          zip,
          state
        );
        const fullAddress = buildFullAddress(address, city || parsedAddr.city, state, zip);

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
        const explicitUrgency = normalizeUrgencyLevel(p.urgency_level || p.urgencyLevel);
        const urgencyPriority = applyUrgencyOverrides({
          detectedPriority: urgencyResult.priority,
          explicitUrgency,
          jobType: p.job_type || p.jobType || '',
          window: p.window || '',
          style: p.style || '',
          job,
          description: descParts.join('\n') || note || ''
        });
        urgencyResult.priority = urgencyPriority;
        console.log('[urgency_eval][book_slot]', {
          priority: urgencyResult.priority || 'NONE',
          job,
          jobType: p.job_type || p.jobType || null,
          window: p.window || null,
          style: p.style || null
        });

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
          [FIELD.leads.gcalEventId]: eventId,
          [FIELD.leads.client]: [clientId],
          [FIELD.leads.caller]: normalizePhone(leadPhone),
          [FIELD.leads.name]: firstName, // Store first name only
          [FIELD.leads.address]: fullAddress,
          [FIELD.leads.job]: job || 'Estimate/Inspection',
          [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm, // Use detected job type if available
          [FIELD.leads.slot]: slotWindow,
          [FIELD.leads.status]: 'Confirmed',
          // Note: Timestamp field is computed by Airtable - do not set startAt
          [FIELD.leads.endAt]: endAt,
          [FIELD.leads.source]: source,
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
        let finalLeadId;
        if (lead?.id) {
          await tblLeads.update(lead.id, appointmentFields);
          finalLeadId = lead.id;
        } else {
          const filterFormula = `{${FIELD.leads.id}} = '${eventId}'`;
          const existing = await tblLeads.select({ filterByFormula, maxRecords: 1 }).all();

          if (existing.length) {
            await tblLeads.update(existing[0].id, appointmentFields);
            finalLeadId = existing[0].id;
          } else {
            const created = await tblLeads.create(appointmentFields);
            finalLeadId = created.id;
          }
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
            serviceAddress: fullAddress,
            summary,
            bookedWindow,
            fromDid: toDid,
            callId: p.call_id || null
          });
        }

        if (p.call_id) {
          try {
            await patchLeadFromKnownContext(p.call_id, {
              [FIELD.leads.priority]: urgencyResult.priority || 'NORMAL',
              [FIELD.leads.job]: job || 'Estimate/Inspection',
              [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm,
              [FIELD.leads.desc]: descParts.join('\n') || note || '',
              [FIELD.leads.slot]: slotWindow,
              [FIELD.leads.status]: 'Confirmed',
              [FIELD.leads.updatedAt]: new Date().toISOString()
            });
          } catch (patchErr) {
            console.error('book_slot: patchLeadFromKnownContext failed', patchErr);
          }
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
          [FIELD.leads.source]: source,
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
      const p = getToolPayload(req.body);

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

      const { clientId: ctxClientId, toDid, fromNumber, leadRecordId } = ctx;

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
      const callerPhoneFromContext = fromNumber || null;
      const rawPhone = callerPhoneFromContext || p.phone || '';
      const phone = normalizePhone(rawPhone);

      const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);

      // For unbooked leads, we can use call_id (or timestamp) as the ID field
      const leadId =
        p.call_id ||
        p.lead_id ||
        new Date().toISOString();

      // Use caller_phone from call context (source of truth) for Caller Number field
      const normalizedCallerPhone = callerPhoneFromContext ? normalizePhone(callerPhoneFromContext) : (phone || rawPhone || '');

      // Detect urgency and job type
      const urgencyResult = detectUrgency(p.job || '', p.description || '', Array.isArray(p.tags) ? p.tags : []);
      const explicitUrgency = normalizeUrgencyLevel(p.urgency_level || p.urgencyLevel);
      const urgencyPriority = applyUrgencyOverrides({
        detectedPriority: urgencyResult.priority,
        explicitUrgency,
        jobType: p.job_type || p.jobType || '',
        window: p.window || p.slot || '',
        style: p.style || '',
        job: p.job || '',
        description: p.description || ''
      });
      urgencyResult.priority = urgencyPriority;
      console.log('[urgency_eval][log_lead]', {
        priority: urgencyResult.priority || 'NONE',
        job: p.job || '',
        jobType: p.job_type || p.jobType || null,
        window: p.window || p.slot || null,
        style: p.style || null
      });
      const isUrgent = urgencyResult.priority === 'URGENT' || urgencyResult.priority === 'DANGER';

      const addressFromPayload = typeof p.address === 'string' ? p.address.trim() : '';
      const zip = p.zip || '';
      const fullAddress = buildFullAddress(addressFromPayload, p.city, p.state, zip);
      const allowedStates = parseMulti(f[FIELD.clients.allowedStates] || '');
      const parsedAddress = parseAddress(addressFromPayload, zip);
      const validationCity = p.city || parsedAddress.city || '';
      const validationLine = buildValidationAddressLine({
        address: addressFromPayload,
        city: validationCity,
        zip,
        allowedStates
      });
      const validationResult = await validateAddressWithGoogle({ addressLine: validationLine });
      const addressValidatedBool = !!(validationResult.ok && validationResult.highConfidence && validationResult.validatedAddress);
      const addressValidated = addressValidatedBool ? validationResult.validatedAddress : null;
      const addressForStorage = addressValidatedBool ? addressValidated : fullAddress;
      const addressValidationMeta = validationResult.ok
        ? validationResult.meta
        : { error: validationResult.error, detail: validationResult.detail };

      const fields = {
        [FIELD.leads.id]: leadId,
        [FIELD.leads.client]: [client.id],
        [FIELD.leads.caller]: normalizedCallerPhone, // Use caller_phone from context (never LLM-parsed)
        [FIELD.leads.name]: p.name || '',
        [FIELD.leads.address]: addressForStorage || '',
        [FIELD.leads.addressRaw]: addressFromPayload || '',
        [FIELD.leads.addressValidated]: addressValidated || '',
        [FIELD.leads.addressValidatedBool]: addressValidatedBool,
        [FIELD.leads.addressValidationMeta]: JSON.stringify(addressValidationMeta || {}),
        [FIELD.leads.job]: p.job || '',
        [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm, // Use detected job type if urgent
        [FIELD.leads.slot]: p.slot || '',
        [FIELD.leads.desc]: p.description || '',
        [FIELD.leads.status]: 'Pending',
        [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
        [FIELD.leads.sourceDid]: toDid || '',
        [FIELD.leads.source]: normalizeLeadSource('call') // Always CALL for voice calls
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

        if (!ownerPhone || ownerPhone.trim() === '') {
          fields[FIELD.leads.urgentIncidentStatus] = 'NO NOTIFY PHONE';
          fields[FIELD.leads.failureCode] = 'OWNER_NOTIFY_EMPTY';
        }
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
      if (leadRecordId) {
        try {
          await tblLeads.update(leadRecordId, fields);
          created = { id: leadRecordId };
        } catch (e) {
          console.error('log_lead Airtable update error', e);
          const errorResult = { ok: false, error: 'airtable_error' };
          if (process.env.NODE_ENV !== 'production') {
            console.log('[tool/log_lead] error response:', JSON.stringify(errorResult, null, 2));
          }
          return res.status(500).json(errorResult);
        }
      } else {
        try {
          created = await tblLeads.create(fields);
          setCallContext(callId, {
            ...ctx,
            leadRecordId: created.id
          });
        } catch (e) {
          console.error('log_lead Airtable error', e);
          const errorResult = { ok: false, error: 'airtable_error' };
          if (process.env.NODE_ENV !== 'production') {
            console.log('[tool/log_lead] error response:', JSON.stringify(errorResult, null, 2));
          }
          return res.status(500).json(errorResult);
        }
      }

      // Handle escalation if priority detected
      if (urgencyResult.priority) {
        const summary = p.description || p.job || 'Roofing issue';
        const serviceAddressForOwner = addressValidatedBool
          ? (addressForStorage || '')
          : `${addressForStorage || ''} (NOT VALIDATED)`.trim();
        await handleEscalation({
          leadId: created.id,
          clientId: client.id,
          priority: urgencyResult.priority,
          callerName: p.name || 'Unknown',
          callerPhone: callerPhoneFromContext || phone || rawPhone || '',
          serviceAddress: serviceAddressForOwner,
          summary,
          bookedWindow: null, // Not booked yet
          fromDid: toDid,
          callId: p.call_id || null
        });
      }

      try {
        await patchLeadFromKnownContext(callId, {
          [FIELD.leads.name]: p.name || undefined,
          [FIELD.leads.caller]: normalizedCallerPhone || undefined,
          [FIELD.leads.address]: addressForStorage || undefined,
          [FIELD.leads.addressRaw]: addressFromPayload || undefined,
          [FIELD.leads.addressValidated]: addressValidated || undefined,
          [FIELD.leads.addressValidatedBool]: addressValidatedBool,
          [FIELD.leads.addressValidationMeta]: JSON.stringify(addressValidationMeta || {}),
          [FIELD.leads.job]: p.job || undefined,
          [FIELD.leads.jobNorm]: fields[FIELD.leads.jobNorm],
          [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
          [FIELD.leads.status]: fields[FIELD.leads.status],
          [FIELD.leads.priority]: urgencyResult.priority || 'NORMAL',
          [FIELD.leads.dataQuality]: 'Complete'
        });
      } catch (patchErr) {
        console.error('log_lead: patchLeadFromKnownContext failed', patchErr);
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
    const p = getToolPayload(req.body);
    const candidateCallId = p.call_id || p.callId || null;
    // Model-provided call_id is not trusted; it must match server-side call context.
    const ctx = candidateCallId ? getCallContext(candidateCallId) : null;
    if (!ctx) {
      console.warn('check_availability: unable to resolve call_id from context');
      return res.status(400).json({ ok: false, error: 'call_context_not_found' });
    }
    const effectiveCallId = candidateCallId;
    p.call_id = effectiveCallId;
    p.callId = effectiveCallId;
    const traceId = generateTraceId(effectiveCallId);

    // Log structured request start
    logRequestStart('check_availability_request', traceId, effectiveCallId, null, ctx.toDid || null);

    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/check_availability] request:', JSON.stringify(req.body, null, 2), { traceId, callId: effectiveCallId });
    }

    // Patch lead with any safe fields we already know
    if (effectiveCallId) {
      const jobNorm = p.job_normalized || normalizeJob(p.job || '', p.tags || []);
      const addressFromPayload = typeof p.address === 'string' ? p.address.trim() : '';
      const fullAddress = buildFullAddress(addressFromPayload, p.city, p.state, p.zip);
      await patchLeadFromKnownContext(effectiveCallId, {
        [FIELD.leads.job]: p.job || undefined,
        [FIELD.leads.jobNorm]: jobNorm || undefined,
        [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
        [FIELD.leads.name]: p.name || undefined,
        [FIELD.leads.caller]: normalizePhone(p.phone || '') || undefined,
        [FIELD.leads.address]: fullAddress || undefined,
        [FIELD.leads.dataQuality]: 'Partial'
      });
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
      const normalizedStyleInput = typeof p.style === 'string' ? p.style.trim().toLowerCase() : '';
      const windowLikeInputs = new Set(['earliest', '9-11', '12-2', '3-5', '9–11', '12–2', '3–5']);
      if (normalizedStyleInput && windowLikeInputs.has(normalizedStyleInput)) {
        p.window = p.window || normalizedStyleInput;
        p.style = 'windows';
      }
      const style =
        (p.style ||
          f[FIELD.clients.style] ||
          'windows');

      if (typeof p.for_date === 'string' && p.for_date.trim().toLowerCase() === 'earliest' && !p.window) {
        p.window = 'earliest';
        p.for_date = '';
      }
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

      // Success: enrich with spoken confirmation including "Today" if applicable
      // {
      //   ok: true,
      //   slot: {
      //     window: "9-11",
      //     startISO: "2025-12-11T14:00:00.000Z",
      //     endISO: "2025-12-11T16:00:00.000Z",
      //     day_text: "Thursday, December 11"
      //   }
      // }
      if (result?.ok && result?.slot) {
        const withToday = buildSpokenConfirmationWithToday({
          dayText: result.slot.day_text,
          windowLabel: result.slot.window_label,
          forDate: result.slot.for_date,
          todayIso: baseTodayIso
        });
        if (withToday) {
          result.slot.spoken_confirmation_with_today = withToday;
        }
      }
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
    const p = getToolPayload(req.body);
    const candidateCallId = p.call_id || p.callId || null;
    // Model-provided call_id is not trusted; it must match server-side call context.
    const ctx = candidateCallId ? getCallContext(candidateCallId) : null;
    if (!ctx) {
      console.warn('book_slot: unable to resolve call_id from context');
      return res.status(400).json({ ok: false, error: 'call_context_not_found' });
    }
    const effectiveCallId = candidateCallId;
    p.call_id = effectiveCallId;
    p.callId = effectiveCallId;
    const traceId = generateTraceId(effectiveCallId);

    // Log structured request start
    logRequestStart('book_slot_request', traceId, effectiveCallId, null, ctx.toDid || null);

    if (process.env.NODE_ENV !== 'production') {
      console.log('[tool/book_slot] request:', JSON.stringify(req.body, null, 2), { traceId, callId: effectiveCallId });
    }
    const rawPhoneDigits = String(p.phone || '').replace(/\D/g, '');
    const rawPhoneLast4 = rawPhoneDigits.length >= 4 ? rawPhoneDigits.slice(-4) : null;
    console.log('book_slot raw payload:', {
      args_path: p.__toolArgsPath || null,
      keys: Object.keys(req.body || {}),
      name: p.name || null,
      phone_last4: rawPhoneLast4,
      address: p.address || null,
      zip: p.zip || null,
      call_id: p.call_id || p.callId || null,
      window: p.window || null,
      for_date: p.for_date || null
    }, { traceId });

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

      const addressFromPayload = typeof p.address === 'string' ? p.address : '';
      const rawAddress = addressFromPayload.replace(/\s+/g, ' ').trim();
      const addressNormalized = rawAddress;
      let zipSource = p.zip ?? p.zip_code ?? p.postal_code ?? '';
      if (!zipSource && addressNormalized) {
        const match = addressNormalized.match(/\b\d{5}\b/);
        if (match) zipSource = match[0];
      }
      const zipNormalized = String(zipSource || '').replace(/\D/g, '');
      const zipRaw = zipNormalized;

      if (addressFromPayload) {
        p.address = addressNormalized;
      }
      if (zipNormalized) {
        p.zip = zipNormalized;
      }

      const phoneDigits = String(ctx?.fromNumber || p.phone || '').replace(/\D/g, '');
      const phoneLast4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : null;
      console.log('book_slot payload keys:', Object.keys(p), { traceId });
      console.log('book_slot normalized input:', {
        name: p.name || null,
        phone_last4: phoneLast4,
        address: addressNormalized || null,
        zip: zipNormalized || null,
        call_id: p.call_id || p.callId || null,
        window: p.window || null,
        for_date: p.for_date || null
      }, { traceId });

      const missingFields = [];
      if (isPlaceholder(p.name)) missingFields.push('name');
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

      // Enforce minimal address + strict zip
      const hasDigit = /\d/.test(addressNormalized);
      const hasLetter = /[A-Za-z]/.test(addressNormalized);
      if (!addressNormalized || addressNormalized.length < 8 || !hasDigit || !hasLetter) {
        return res.status(400).json({
          ok: false,
          error: 'NEED_ADDRESS',
          message: 'Missing or invalid street address. Ask caller to repeat street number + street name.'
        });
      }
      if (zipNormalized.length !== 5) {
        return res.status(400).json({
          ok: false,
          error: 'NEED_ZIP',
          message: 'ZIP must be 5 digits.'
        });
      }

      // -----------------------------
      // Resolve client strictly by call_id -> context
      // -----------------------------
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
          case '3–5':
            return 'between 3 and 5 in the afternoon';
          default:
            return `between ${booked.winLabel}`;
        }
      })();

      // -----------------------------
      // Create or UPDATE the calendar event
      // -----------------------------
      const callerPhoneFromContext = ctx?.fromNumber || null;
      const rawPhone = callerPhoneFromContext || p.phone || '';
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
        `Phone: ${formatPhonePretty(callerPhoneFromContext || phone || rawPhone || '')}`,
        roofAgeText ? `Roof age: ${roofAgeText}` : null,
        p.description ? `Notes: ${p.description}` : null,
        p.access_notes ? `Access notes: ${p.access_notes}` : null
      ].filter(Boolean);

      const allowedStatesForDisplay = parseMulti(f[FIELD.clients.allowedStates] || '');
      const singleAllowedState = getSingleAllowedState(allowedStatesForDisplay);

      const city = p.city || '';
      const state = p.state || singleAllowedState;
      const parsedAddr = parseAddress(addressNormalized, zipRaw);
      let parsedCity = parsedAddr.city || '';
      if (parsedCity && addressNormalized.toLowerCase().includes(parsedCity.toLowerCase())) {
        parsedCity = '';
      }
      const displayAddress = formatDisplayAddress(
        addressNormalized,
        city || parsedCity,
        zipRaw,
        state
      );
      const fullAddress = buildFullAddress(addressNormalized, city || parsedCity, state, zipRaw);

      const requestBody = {
        summary: `${firstName} – ${displayAddress} – ${p.job || ''}`,
        description: descParts.join('\n'),
        start: { dateTime: booked.startISO, timeZone: clientTz },
        end: { dateTime: booked.endISO, timeZone: clientTz }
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
            address: fullAddress,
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
            address: fullAddress,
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
      setCallContext(effectiveCallId, {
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
      // Address validation (post-booking, pre-owner SMS)
      // -----------------------------
      const allowedStates = parseMulti(f[FIELD.clients.allowedStates] || '');
      const validationLine = buildValidationAddressLine({
        address: addressNormalized,
        city: city || parsedCity,
        zip: zipRaw,
        allowedStates
      });
      const validationResult = await validateAddressWithGoogle({ addressLine: validationLine, traceId });
      const addressValidatedBool = !!(validationResult.ok && validationResult.highConfidence && validationResult.validatedAddress);
      const addressValidated = addressValidatedBool ? validationResult.validatedAddress : null;
      const addressValidationMeta = validationResult.ok
        ? validationResult.meta
        : { error: validationResult.error, detail: validationResult.detail };
      const addressForStorage = addressValidatedBool ? addressValidated : fullAddress;
      const ownerAddressForSms = addressValidatedBool
        ? (addressValidated || '')
        : `${fullAddress || ''} (NOT VALIDATED)`.trim();

      if (addressValidatedBool && addressValidated) {
        try {
          await gcal.events.patch({
            calendarId: calId,
            eventId: eventId,
            requestBody: {
              location: addressValidated
            }
          });
        } catch (e) {
          console.error('book_slot: failed to update event location with validated address', e);
        }
      }

      // -----------------------------
      // Best-effort SMS + Airtable logging (UPSERT)
      // -----------------------------
      try {
        // From number priority:
        // 1) client Notify From
        // 2) TWILIO_FROM_NUMBER fallback
        const fromDid = getNotifyFromNumber(f);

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
            case '3–5':
              return 'between 3 and 5 in the afternoon';
            default:
              return `between ${booked.winLabel}`;
          }
        })();
        const windowFormatted = windowLabelForSms.replace('between ', '').replace(' in the morning', ' AM').replace(' in the afternoon', ' PM');

        // Build customer confirmation SMS message (always build, send if caller_phone available)
        const hoursUntilStart = (new Date(booked.startISO) - new Date()) / (1000 * 60 * 60);
        const customerMsg = formatCustomerConfirmationSms(
          businessName,
          dayText,
          windowFormatted,
          isReschedule,
          hoursUntilStart,
          36,
          24
        );

        // Determine urgency for owner SMS labeling
        const ownerUrgency = applyUrgencyOverrides({
          detectedPriority: null,
          explicitUrgency: normalizeUrgencyLevel(p.urgency_level || p.urgencyLevel),
          jobType: p.job_type || p.jobType || '',
          window: p.window || '',
          style: p.style || '',
          job: p.job || '',
          description: p.description || ''
        });
        const urgencyPrefix = ownerUrgency ? '🚨 URGENT ' : '';
        const ackSuffix = ownerUrgency ? ' Reply 1 / OK / ACK to acknowledge.' : '';

        // Resolve First-to-Notify contact phone with fallback: First-to-Notify -> Backup-to-Notify -> After Hours Contact Phone
        const firstToNotify = normalizePhone(f[FIELD.clients.firstToNotify] || '');
        const backupToNotify = normalizePhone(f[FIELD.clients.backupToNotify] || '');
        const afterHoursContact = normalizePhone(f[FIELD.clients.afterHoursContact] || '');

        // Determine which phone to use (strict fallback order)
        const notificationPhone = firstToNotify || backupToNotify || afterHoursContact;

        // Send First-to-Notify SMS if phone available (booking still succeeds if not)
        if (notificationPhone && notificationPhone.trim() !== '') {
          if (ownerUrgency) {
            console.log('book_slot: Urgent booking detected, skipping owner booking SMS (handled by escalation)', {
              clientId,
              callId: effectiveCallId,
              notificationPhone
            });
          } else {
            // Extract first name and format phone nicely
            const firstName = extractFirstName(p.name || '');
            const prettyPhone = formatPhonePretty(phone || rawPhone || '');

            // Build First-to-Notify SMS with roof age and access notes if present
            const notificationNotes = [];
            const roofAgeText = p.roof_age_text || (p.roof_age ? `~${p.roof_age} yrs` : null);
            if (roofAgeText) notificationNotes.push(`Roof age: ${roofAgeText}`);
            if (p.access_notes) notificationNotes.push(p.access_notes);
            const notesText = notificationNotes.length > 0 ? ` ${notificationNotes.join('. ')}.` : '';

            const notificationMsg = isReschedule
              ? `${urgencyPrefix}Updated ${businessName} booking: ${firstName} – ${ownerAddressForSms || ''} – ${windowFormatted} on ${dayText}. Phone: ${prettyPhone}.${notesText}${ackSuffix}`
              : `${urgencyPrefix}New ${businessName} booking: ${firstName} – ${ownerAddressForSms || ''} – ${windowFormatted} on ${dayText}. Phone: ${prettyPhone}.${notesText}${ackSuffix}`;

            await sendSms(notificationPhone, notificationMsg, fromDid, { includeOptOut: false });

            console.log('book_slot: First-to-Notify SMS sent', {
              clientId,
              leadId: eventId,
              callId: effectiveCallId,
              notificationPhone,
              usedFirstToNotify: !!firstToNotify,
              usedBackupToNotify: !firstToNotify && !!backupToNotify,
              usedAfterHours: !firstToNotify && !backupToNotify && !!afterHoursContact
            });
          }
        } else {
          console.error('book_slot: No valid First-to-Notify phone found', {
            clientId,
            leadId: eventId,
            callId: effectiveCallId,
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
                callId: effectiveCallId,
                originalPhone: customerPhoneFromContext,
                normalizedPhone: customerPhone,
                leadId: eventId
              });
              // Booking still succeeds - just log the SMS failure
            } else if (smsResult.success) {
              console.log('book_slot: Customer SMS sent', {
                clientId,
                callId: effectiveCallId,
                leadId: eventId,
                customerPhone
              });
            }
          } catch (smsError) {
            // Catch any SMS errors and log but don't fail booking
            console.error('book_slot: Customer SMS error (booking still succeeds)', {
              clientId,
              callId: effectiveCallId,
              leadId: eventId,
              customerPhone,
              error: smsError
            });
          }
        } else {
          console.warn('book_slot: No caller_phone in context, skipping customer SMS', {
            clientId,
            callId: effectiveCallId,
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
        const explicitUrgency = normalizeUrgencyLevel(p.urgency_level || p.urgencyLevel);
        const urgencyPriority = applyUrgencyOverrides({
          detectedPriority: urgencyResult.priority,
          explicitUrgency,
          jobType: p.job_type || p.jobType || '',
          window: p.window || '',
          style: p.style || '',
          job: p.job || '',
          description: p.description || ''
        });
        urgencyResult.priority = urgencyPriority;
        console.log('[urgency_eval][book_slot_post]', {
          priority: urgencyResult.priority || 'NONE',
          job: p.job || '',
          jobType: p.job_type || p.jobType || null,
          window: p.window || null,
          style: p.style || null
        });
        const isUrgent = urgencyResult.priority === 'URGENT' || urgencyResult.priority === 'DANGER';

        const fields = {
          [FIELD.leads.id]: eventId,
          [FIELD.leads.gcalEventId]: eventId,
          [FIELD.leads.client]: [clientId],
          [FIELD.leads.caller]: normalizedCallerPhone, // Use caller_phone from context (never LLM-parsed)
          [FIELD.leads.name]: p.name || '',
          [FIELD.leads.address]: addressForStorage || '',
          [FIELD.leads.addressRaw]: addressNormalized || '',
          [FIELD.leads.addressValidated]: addressValidated || '',
          [FIELD.leads.addressValidatedBool]: addressValidatedBool,
          [FIELD.leads.addressValidationMeta]: JSON.stringify(addressValidationMeta || {}),
          [FIELD.leads.job]: p.job || '',
          [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm, // Use detected job type if urgent
          [FIELD.leads.slot]: humanSummary,
          [FIELD.leads.desc]: p.description || '',
          [FIELD.leads.status]: 'Confirmed',
          [FIELD.leads.tags]: Array.isArray(p.tags) ? p.tags : undefined,
          [FIELD.leads.sourceDid]: did || '',
          [FIELD.leads.source]: normalizeLeadSource('call') // Always CALL for voice calls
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

          if (!notificationPhone || notificationPhone.trim() === '') {
            fields[FIELD.leads.urgentIncidentStatus] = 'NO NOTIFY PHONE';
            fields[FIELD.leads.failureCode] = 'OWNER_NOTIFY_EMPTY';
          }
        }

        if (p.call_id) {
          try {
            await patchLeadFromKnownContext(p.call_id, {
              [FIELD.leads.priority]: urgencyResult.priority || 'NORMAL',
              [FIELD.leads.job]: p.job || undefined,
              [FIELD.leads.jobNorm]: urgencyResult.jobType || jobNorm,
              [FIELD.leads.desc]: p.description || '',
              [FIELD.leads.slot]: humanSummary,
              [FIELD.leads.status]: 'Confirmed',
              [FIELD.leads.updatedAt]: new Date().toISOString()
            });
          } catch (patchErr) {
            console.error('book_slot: patchLeadFromKnownContext failed', patchErr);
          }
        }


        // Set transcript and recording URLs if available
        if (FIELD.leads.transcript && p.transcript_url) {
          fields[FIELD.leads.transcript] = p.transcript_url;
        }
        if (FIELD.leads.recording && p.recording_url) {
          fields[FIELD.leads.recording] = p.recording_url;
        }

        const leadRecordId = ctx?.leadRecordId || null;
        let existingRec = null;

        if (leadRecordId) {
          existingRec = await tblLeads.find(leadRecordId);
        } else {
          // Upsert into Airtable by Lead ID (= eventId)
          const filterFormula = `{${FIELD.leads.id}} = '${eventId}'`;
          const existing = await tblLeads
            .select({ filterByFormula: filterFormula, maxRecords: 1 })
            .all();
          existingRec = existing[0] || null;
        }

        // Handle reschedule flags if this is a reschedule
        if (isReschedule && existingRec) {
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

          await tblLeads.update(existingRec.id, updateFields);
        } else if (existingRec) {
          await tblLeads.update(existingRec.id, fields);
        } else {
          const created = await tblLeads.create(fields);
          if (effectiveCallId) {
            setCallContext(effectiveCallId, {
              ...ctx,
              leadRecordId: created.id
            });
          }
        }

        if (urgencyResult.priority) {
          const summary = p.description || p.job || 'Roofing issue';
          const escalationLeadId = existingRec?.id || eventId;
          await handleEscalation({
            leadId: escalationLeadId,
            clientId,
            priority: urgencyResult.priority,
            callerName: p.name || 'Unknown',
            callerPhone: phone || rawPhone || '',
            serviceAddress: addressForStorage || '',
            summary,
            bookedWindow: humanSummary,
            fromDid: did || null,
            callId: p.call_id || null
          });
        }
      } catch (logErr) {
        console.error('book_slot post-booking log error', logErr);
        // booking is on calendar already; don't change response
      }

      try {
        const patchCallerPhone = normalizePhone(ctx?.fromNumber || p.phone || '');
        await patchLeadFromKnownContext(effectiveCallId, {
          [FIELD.leads.name]: p.name || undefined,
          [FIELD.leads.caller]: patchCallerPhone || undefined,
          [FIELD.leads.job]: p.job || undefined,
          [FIELD.leads.address]: addressForStorage || undefined,
          [FIELD.leads.addressRaw]: addressNormalized || undefined,
          [FIELD.leads.addressValidated]: addressValidated || undefined,
          [FIELD.leads.addressValidatedBool]: addressValidatedBool,
          [FIELD.leads.addressValidationMeta]: JSON.stringify(addressValidationMeta || {}),
          [FIELD.leads.slot]: booked.winLabel || undefined,
          [FIELD.leads.status]: 'Confirmed',
          [FIELD.leads.dataQuality]: 'Complete',
          [FIELD.leads.gcalEventId]: eventId
        });
      } catch (patchErr) {
        console.error('book_slot: patchLeadFromKnownContext failed', patchErr);
      }

      // Generate spoken strings for assistant to use verbatim (no LLM date computation)
      // Format: "Monday, December 22" (no ordinals like "twenty second")
      const spokenDate = dayText; // Use day_text exactly as formatted

      // Format: "between 3 and 5 PM" (convert window_label to spoken format)
      const spokenWindow = formatSpokenWindow(windowLabel);

      // Generate complete spoken confirmation sentence
      const spokenConfirmation = `${spokenDate} ${spokenWindow}`;
      const spokenConfirmationWithToday = buildSpokenConfirmationWithToday({
        dayText: spokenDate,
        windowLabel,
        forDate: booked.forDate,
        todayIso: ctx?.today_iso || null
      });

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
          spoken_confirmation: spokenConfirmation, // e.g. "Monday, December 22 between 3 and 5 PM"
          spoken_confirmation_with_today: spokenConfirmationWithToday // e.g. "Today (Monday, December 22) between 3 and 5 PM"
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
}

