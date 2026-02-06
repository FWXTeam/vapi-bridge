import crypto from 'crypto';
import fetch from 'node-fetch';
import { google } from 'googleapis';

export function registerOAuthRoutes(app, deps) {
  const {
    tblClients,
    FIELD,
    makeOAuthClient,
    randomSecureString,
    calendarForClient
  } = deps;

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
}

