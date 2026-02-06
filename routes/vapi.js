export function registerVapiRoutes(app, deps) {
  const {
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
  } = deps;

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

      let leadRecordId = null;
      try {
        const clientSlug = asStr(f[FIELD.clients.clientId] || clientRecordId);
        leadRecordId = await getOrCreateLeadRecordId(callId, toDid, clientRecordId, clientSlug, fromNumber);
      } catch (err) {
        console.error('Failed to precreate lead record', { traceId, callId, error: err });
      }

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
        lead_record_id: leadRecordId || '',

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
          leadRecordId: leadRecordId || null,
          toDid,
          fromNumber,
          today_iso: todayIso,
          current_year: currentYear
        });
      }

      const responsePayload = buildVapiAssistantResponse(
        process.env.VAPI_ASSISTANT_ID,
        vars
      );
      responsePayload.metadata = {
        client_id: client.id,
        toDid,
        from: fromNumber,
        call_id: vapiCallId
      };

      if (!responsePayload?.assistantOverrides?.variableValues) {
        console.error('[VAPI_RESPONSE_SHAPE_ERROR] assistantOverrides.variableValues missing', {
          hasAssistantId: !!responsePayload?.assistantId,
          hasOverrides: !!responsePayload?.assistantOverrides
        });
      }

      console.log('[VAPI_RESPONSE_SHAPE]', {
        keys: Object.keys(responsePayload || {}),
        variableValuesCount: Object.keys(responsePayload?.assistantOverrides?.variableValues || {}).length
      });

      return res.json(responsePayload);
    } catch (e) {
      console.error('Error in /vapi/assistant', e);
      return res.status(500).json({ error: 'internal_error' });
    }
  });
}

