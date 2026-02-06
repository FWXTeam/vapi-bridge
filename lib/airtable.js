import Airtable from 'airtable';

const { AIRTABLE_API_KEY, AIRTABLE_BASE_ID } = process.env;

// ───────────────────── Airtable: tables ──────────────────
const base = new Airtable({ apiKey: AIRTABLE_API_KEY }).base(AIRTABLE_BASE_ID);
const tblClients = base('Clients');
const tblLeads = base('Leads Ledger');
// Note: Appointments and LeadNotes will be stored in Leads Ledger with status-based filtering
// In a future migration, these could be separate tables

export { base, tblClients, tblLeads };

