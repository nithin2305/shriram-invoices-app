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
  cancelled?: boolean;      // kept on record, but counts as zero everywhere
  cancelReason?: string;
  cancelledAt?: string;     // ISO timestamp
}

/** Amount an invoice adds to totals: a cancelled invoice counts as zero. */
export function billedTotal(r: StoredInvoice): number {
  return r.cancelled ? 0 : Number(r.total) || 0;
}

/** Contents of a backup file. */
export interface Backup {
  invoices: StoredInvoice[];
  clients: StoredClient[];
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
    return this.listAll<StoredInvoice>((from, to) => this.sb
      .from('invoices').select('data')
      .gte('iso_date', fromIso).lte('iso_date', toIso)
      .order('iso_date').order('invoice_no').range(from, to));
  }

  /** All invoices of one client, optionally limited to an iso-date range. */
  async listByClient(customerName: string, fromIso?: string, toIso?: string): Promise<StoredInvoice[]> {
    return this.listAll<StoredInvoice>((from, to) => {
      let q = this.sb.from('invoices').select('data').eq('customer_name', customerName);
      if (fromIso) { q = q.gte('iso_date', fromIso); }
      if (toIso) { q = q.lte('iso_date', toIso); }
      return q.order('iso_date').order('invoice_no').range(from, to);
    });
  }

  /** All invoices of an Indian financial year (April fyStart – March fyStart+1). */
  async listByFinancialYear(fyStart: number): Promise<StoredInvoice[]> {
    const start = `${fyStart}-04-01`;
    const end = `${fyStart + 1}-04-01`;
    return this.listAll<StoredInvoice>((from, to) => this.sb
      .from('invoices').select('data')
      .gte('iso_date', start).lt('iso_date', end)
      .order('iso_date').order('invoice_no').range(from, to));
  }

  async listRecent(limit = 50): Promise<StoredInvoice[]> {
    const { data, error } = await this.sb
      .from('invoices').select('data')
      .order('saved_at', { ascending: false }).limit(limit);
    if (error) { throw error; }
    return (data ?? []).map(r => r.data as StoredInvoice);
  }

  /**
   * Fetch every matching row, page by page. Supabase returns at most 1000 rows
   * per request, so a single select would silently miss the rest.
   */
  private async listAll<T>(
    page: (from: number, to: number) => PromiseLike<{ data: { data: unknown }[] | null; error: { code?: string } | null }>
  ): Promise<T[]> {
    const out: T[] = [];
    for (;;) {
      const { data, error } = await page(out.length, out.length + 999);
      if (error && error.code !== 'PGRST103') { throw error; }   // PGRST103 = asked past the last row
      if (!data?.length) { return out; }
      data.forEach(r => out.push(r.data as T));
    }
  }

  /** Cancel an invoice (with a reason), or reopen it (reason = null). It is never deleted. */
  async setCancelled(invoiceNo: string, reason: string | null): Promise<void> {
    const rec = await this.getInvoice(invoiceNo);
    if (!rec) { throw new Error('Invoice not found.'); }
    const { cancelled, cancelReason, cancelledAt, ...rest } = rec;
    const data: StoredInvoice = reason === null ? rest
      : { ...rest, cancelled: true, cancelReason: reason, cancelledAt: new Date().toISOString() };
    const { data: changed, error } = await this.sb.from('invoices')
      .update({ data }).eq('invoice_no', invoiceNo).select('invoice_no');
    if (error) { throw error; }
    if (!changed?.length) { throw new Error('The invoice was not changed.'); }
  }

  rowToInvoice(rec: StoredInvoice, company: Invoice['company']): Invoice {
    return {
      company,
      customer: { ...rec.customer },
      invoiceNo: rec.invoiceNo,
      date: rec.dateDisplay,
      // copies, so editing the form never changes the saved list
      vehicles: (rec.vehicles ?? []).map(v => ({ ...v })),
      charges: (rec.charges ?? []).map(c => ({ ...c })),
      lrRows: (rec.lrRows ?? []).map(l => ({ ...l })),
      gstNote: rec.gstNote,
      amountInWords: rec.amountInWords,
      digitalSignature: rec.digitalSignature,
      signatoryName: rec.signatoryName,
      bothCopies: rec.bothCopies,
      cancelled: !!rec.cancelled
    };
  }

  // ---------------- BACKUP / RESTORE ----------------
  async exportAll(): Promise<string> {
    const [invoices, clients] = await Promise.all([
      this.listAll<StoredInvoice>((from, to) =>
        this.sb.from('invoices').select('data').order('invoice_no').range(from, to)),
      this.listAll<StoredClient>((from, to) =>
        this.sb.from('clients').select('data').order('id').range(from, to))
    ]);
    return JSON.stringify(
      { version: 1, exportedAt: new Date().toISOString(), invoices, clients },
      null, 2
    );
  }

  /** Read and check a backup file without changing anything. */
  parseBackup(json: string): Backup {
    const p = JSON.parse(json);
    if (!Array.isArray(p?.invoices) || p.invoices.some((r: StoredInvoice) => !r?.invoiceNo)) {
      throw new Error('this is not a backup file from this app.');
    }
    return { invoices: p.invoices, clients: Array.isArray(p.clients) ? p.clients : [] };
  }

  /**
   * Restore a backup. Invoices with the same number are replaced by the backup's
   * version. Clients are only added when no client with that name exists.
   */
  async importAll(backup: Backup): Promise<void> {
    for (let i = 0; i < backup.invoices.length; i += 500) {
      const rows: InvoiceRow[] = backup.invoices.slice(i, i + 500).map(rec => ({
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
    const key = (name: string | undefined) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    const known = new Set((await this.listClients()).map(c => key(c.name)));
    const missing = backup.clients.filter(c => {
      const k = key(c.name);
      if (!k || known.has(k)) { return false; }
      known.add(k);
      return true;
    });
    if (missing.length) {
      const { error } = await this.sb.from('clients').insert(missing.map(c => {
        const { id, ...rest } = c;
        return { name: rest.name, data: rest };
      }));
      if (error) { throw error; }
    }
  }

  private toIso(ddmmyyyy: string): string {
    const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec((ddmmyyyy || '').trim());
    return m ? `${m[3]}-${m[2]}-${m[1]}` : new Date().toISOString().slice(0, 10);
  }
}
