import { Injectable } from '@angular/core';
import { createClient, Session, SupabaseClient } from '@supabase/supabase-js';
import { Invoice, CustomerDetails, invoiceTotal } from './invoice.model';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.config';

/** A stored invoice (header fields + the variable-length parts). */
export interface StoredInvoice {
  invoiceNo: string;        // primary key
  isoDate: string;          // yyyy-mm-dd, for month queries
  dateDisplay: string;      // dd.mm.yyyy
  customer: CustomerDetails;
  vehicles: { vehicleNo: string; vehicleType: string }[];
  charges: { label: string; amount: number }[];
  lrRows: { lrNo: string; date: string; from: string; to: string; description: string; pkgs: string }[];
  gstNote: string;
  amountInWords: string;
  total: number;
  digitalSignature: boolean;
  signatoryName: string;
  bothCopies: boolean;
  savedAt: string;          // ISO timestamp
}

export interface StoredClient extends CustomerDetails {
  id?: number;
}

/** One row of the `invoices` table. The full invoice lives in `data` (jsonb). */
interface InvoiceRow {
  invoice_no: string;
  iso_date: string;
  saved_at: string;
  total: number;
  customer_name: string;
  data: StoredInvoice;
}

/**
 * Stores all data in a Supabase (cloud Postgres) database.
 * Works both locally (npm start) and when deployed to GitHub Pages, and syncs
 * across every device. Configure your project in `supabase.config.ts`.
 */
@Injectable({ providedIn: 'root' })
export class DataService {
  private sb: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  // ---------------- AUTH ----------------
  /** The stored session, if the user logged in before (survives reloads). */
  async getSession(): Promise<Session | null> {
    const { data } = await this.sb.auth.getSession();
    return data.session;
  }

  /** Email + password sign-in. Returns an error message, or null on success. */
  async signIn(email: string, password: string): Promise<string | null> {
    const { error } = await this.sb.auth.signInWithPassword({ email, password });
    return error ? error.message : null;
  }

  async signOut(): Promise<void> {
    await this.sb.auth.signOut();
  }

  // ---------------- CLIENTS ----------------
  async listClients(): Promise<StoredClient[]> {
    const { data, error } = await this.sb.from('clients').select('id, data').order('name');
    if (error) { throw error; }
    return (data ?? []).map(r => ({ ...(r.data as CustomerDetails), id: r.id as number }));
  }

  async addClient(c: CustomerDetails): Promise<void> {
    const { id, ...rest } = c as StoredClient;
    const { error } = await this.sb.from('clients').insert({ name: rest.name, data: rest });
    if (error) { throw error; }
  }

  async updateClient(c: StoredClient): Promise<void> {
    if (c.id == null) { throw new Error('Client has no id.'); }
    const { id, ...rest } = c;
    const { error } = await this.sb.from('clients')
      .update({ name: rest.name, data: rest }).eq('id', id);
    if (error) { throw error; }
  }

  async deleteClient(id: number): Promise<void> {
    const { error } = await this.sb.from('clients').delete().eq('id', id);
    if (error) { throw error; }
  }

  /** Seed the client table once (only if it is currently empty). */
  async seedClientsIfEmpty(list: CustomerDetails[]): Promise<void> {
    const { count, error } = await this.sb
      .from('clients')
      .select('id', { count: 'exact', head: true });
    if (error) { throw error; }
    if ((count ?? 0) === 0 && list.length) {
      const rows = list.map(c => ({ name: c.name, data: c }));
      const { error: insErr } = await this.sb.from('clients').insert(rows);
      if (insErr) { throw insErr; }
    }
  }

  // ---------------- INVOICES ----------------
  /**
   * Save an invoice. With replace = false an existing invoice is never touched:
   * the database refuses the duplicate number and this returns false.
   * With replace = true the invoice with that number is overwritten.
   */
  async saveInvoice(inv: Invoice, replace: boolean): Promise<boolean> {
    const rec: StoredInvoice = {
      invoiceNo: inv.invoiceNo,
      isoDate: this.toIso(inv.date),
      dateDisplay: inv.date,
      customer: { ...inv.customer },
      vehicles: inv.vehicles,
      charges: inv.charges,
      lrRows: inv.lrRows,
      gstNote: inv.gstNote,
      amountInWords: inv.amountInWords,
      total: invoiceTotal(inv),
      digitalSignature: inv.digitalSignature,
      signatoryName: inv.signatoryName,
      bothCopies: inv.bothCopies,
      savedAt: new Date().toISOString()
    };
    const row: InvoiceRow = {
      invoice_no: rec.invoiceNo,
      iso_date: rec.isoDate,
      saved_at: rec.savedAt,
      total: rec.total,
      customer_name: rec.customer.name,
      data: rec
    };
    const { error } = replace
      ? await this.sb.from('invoices').upsert(row, { onConflict: 'invoice_no' })
      : await this.sb.from('invoices').insert(row);
    if (!replace && error?.code === '23505') { return false; }   // Postgres unique violation
    if (error) { throw error; }
    return true;
  }

  /** Fetch a single saved invoice by its number (used to populate the form when modifying). */
  async getInvoice(invoiceNo: string): Promise<StoredInvoice | null> {
    const { data, error } = await this.sb
      .from('invoices').select('data').eq('invoice_no', invoiceNo).maybeSingle();
    if (error) { throw error; }
    return data ? (data.data as StoredInvoice) : null;
  }

  /** Invoices whose INVOICE DATE (not saved/created date) is between fromIso and toIso, both inclusive. */
  async listByInvoiceDate(fromIso: string, toIso: string): Promise<StoredInvoice[]> {
    const { data, error } = await this.sb
      .from('invoices').select('data')
      .gte('iso_date', fromIso).lte('iso_date', toIso)
      .order('iso_date').order('invoice_no');
    if (error) { throw error; }
    return (data ?? []).map(r => r.data as StoredInvoice);
  }

  /** All invoices of one client, optionally limited to an iso-date range. */
  async listByClient(customerName: string, fromIso?: string, toIso?: string): Promise<StoredInvoice[]> {
    let q = this.sb.from('invoices').select('data')
      .eq('customer_name', customerName).order('iso_date');
    if (fromIso) { q = q.gte('iso_date', fromIso); }
    if (toIso) { q = q.lte('iso_date', toIso); }
    const { data, error } = await q;
    if (error) { throw error; }
    return (data ?? []).map(r => r.data as StoredInvoice);
  }

  /** All invoices of an Indian financial year (April fyStart – March fyStart+1). */
  async listByFinancialYear(fyStart: number): Promise<StoredInvoice[]> {
    const start = `${fyStart}-04-01`;
    const end = `${fyStart + 1}-04-01`;
    const { data, error } = await this.sb
      .from('invoices').select('data')
      .gte('iso_date', start).lt('iso_date', end)
      .order('iso_date');
    if (error) { throw error; }
    return (data ?? []).map(r => r.data as StoredInvoice);
  }

  async listRecent(limit = 50): Promise<StoredInvoice[]> {
    const { data, error } = await this.sb
      .from('invoices').select('data')
      .order('saved_at', { ascending: false }).limit(limit);
    if (error) { throw error; }
    return (data ?? []).map(r => r.data as StoredInvoice);
  }

  async deleteInvoice(invoiceNo: string): Promise<void> {
    const { error } = await this.sb.from('invoices').delete().eq('invoice_no', invoiceNo);
    if (error) { throw error; }
  }

  rowToInvoice(rec: StoredInvoice, company: Invoice['company']): Invoice {
    return {
      company,
      customer: { ...rec.customer },
      invoiceNo: rec.invoiceNo,
      date: rec.dateDisplay,
      vehicles: rec.vehicles ?? [],
      charges: rec.charges ?? [],
      lrRows: rec.lrRows ?? [],
      gstNote: rec.gstNote,
      amountInWords: rec.amountInWords,
      digitalSignature: rec.digitalSignature,
      signatoryName: rec.signatoryName,
      bothCopies: rec.bothCopies
    };
  }

  // ---------------- BACKUP / RESTORE ----------------
  async exportAll(): Promise<string> {
    const [inv, cli] = await Promise.all([
      this.sb.from('invoices').select('data'),
      this.sb.from('clients').select('data')
    ]);
    if (inv.error) { throw inv.error; }
    if (cli.error) { throw cli.error; }
    const invoices = (inv.data ?? []).map(r => r.data);
    const clients = (cli.data ?? []).map(r => r.data);
    return JSON.stringify(
      { version: 1, exportedAt: new Date().toISOString(), invoices, clients },
      null, 2
    );
  }

  async importAll(json: string): Promise<void> {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed.invoices) && parsed.invoices.length) {
      const rows: InvoiceRow[] = parsed.invoices.map((rec: StoredInvoice) => ({
        invoice_no: rec.invoiceNo,
        iso_date: rec.isoDate ?? this.toIso(rec.dateDisplay),
        saved_at: rec.savedAt ?? new Date().toISOString(),
        total: Number(rec.total) || 0,
        customer_name: rec.customer?.name ?? '',
        data: rec
      }));
      const { error } = await this.sb.from('invoices').upsert(rows, { onConflict: 'invoice_no' });
      if (error) { throw error; }
    }
    if (Array.isArray(parsed.clients) && parsed.clients.length) {
      const rows = parsed.clients.map((c: StoredClient) => {
        const { id, ...rest } = c;
        return { name: rest.name, data: rest };
      });
      const { error } = await this.sb.from('clients').insert(rows);
      if (error) { throw error; }
    }
  }

  private toIso(ddmmyyyy: string): string {
    const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec((ddmmyyyy || '').trim());
    return m ? `${m[3]}-${m[2]}-${m[1]}` : new Date().toISOString().slice(0, 10);
  }
}
