export function registerOpsRoutes(app, deps) {
  const {
    tblLeads,
    FIELD,
    processEscalationReminders,
    requireSecret,
    Twiml
  } = deps;

  // ───────────────────────── Ops ─────────────────────────────
  app.get('/health', (_, res) => res.json({ ok: true, time: new Date().toISOString() }));

  app.get('/env-check', (_, res) => {
    const mask = v => v ? v.slice(0, 4) + '...' + v.slice(-4) : 'MISSING';
    res.json({
      APP_SECRET: !!process.env.APP_SECRET,
      TZ: process.env.TZ,
      TWILIO_ACCOUNT_SID: mask(process.env.TWILIO_ACCOUNT_SID),
      TWILIO_FROM_NUMBER: process.env.TWILIO_FROM_NUMBER || 'MISSING',
      AIRTABLE_BASE_ID: process.env.AIRTABLE_BASE_ID || 'MISSING',
      AIRTABLE_API_KEY: mask(process.env.AIRTABLE_API_KEY),
      GOOGLE_CLIENT_ID: (process.env.GOOGLE_CLIENT_ID || '').split('.').pop() ? 'SET' : 'MISSING',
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
}

