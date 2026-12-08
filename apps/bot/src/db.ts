// BotDb: everything the bot reads/writes in Supabase (service role, server-only). Decisions go
// through the decide_approval RPC so the bot and dashboard share one set of rules.
import type { SupabaseClient } from '@supabase/supabase-js';
import { NOTICE_ACTIONS, type OperatorNotice, type OperatorStatus } from './operator';
import type { AgentLite, BotApproval, BotReport, BudgetAlert, Decision, ExternalAlert, QuickFacts, SpendRow, VoiceNoteState } from './types';

export const APPROVAL_COLS = '*, requests(priority,title,due_date,clients(name))';
const REPORT_COLS = 'id,agent_id,report_date,kind,body_md,data,created_at,telegram_sent_at';
export const BROADCAST_KINDS = ['daily_digest', 'morning_brief', 'weekly'] as const;

export interface NewRequest { text: string; priority: string; dueDate: string | null; clientSlug: string | null }
export interface NewVoiceNote { chatId: number; messageId: number; audio: Uint8Array; mediaType: string; seconds: number | null }

export interface BotDb {
  getSettings(): Promise<Record<string, unknown>>;
  setPaused(paused: boolean): Promise<void>;
  unsentApprovals(limit: number): Promise<BotApproval[]>;
  pendingApprovals(limit: number): Promise<{ rows: BotApproval[]; total: number }>;
  getApproval(id: string): Promise<BotApproval | null>;
  /** Stores the Telegram message id once (only if none is stored yet). */
  setApprovalMessageId(id: string, messageId: number): Promise<void>;
  decide(id: string, decision: Decision, note: string | null): Promise<string>;
  decidedSince(sinceIso: string): Promise<BotApproval[]>;
  unsentReports(sinceIso: string): Promise<BotReport[]>;
  markReportSent(id: string): Promise<void>;
  /** Daily-budget alerts not yet sent to Telegram (oldest first). */
  unsentBudgetAlerts(): Promise<BudgetAlert[]>;
  markBudgetAlertSent(id: string): Promise<void>;
  /** Alerts from other apps not yet sent to Telegram (oldest first). */
  unsentExternalAlerts(sinceIso: string): Promise<ExternalAlert[]>;
  markExternalAlertSent(id: string): Promise<void>;
  latestReport(kind: BotReport['kind'], date: string): Promise<BotReport | null>;
  reportFacts(date: string): Promise<QuickFacts>;
  spendRows(sinceIso: string): Promise<SpendRow[]>;
  agents(): Promise<AgentLite[]>;
  createRequest(r: NewRequest): Promise<{ id: string; clientFound: boolean }>;
  /** Queues a Telegram voice note for the worker (voice_notes, 20260929050000_voice_notes.sql). Returns its id. */
  createVoiceNote(v: NewVoiceNote): Promise<string>;
  /** Status + transcript (never the audio); null when the row is gone. */
  getVoiceNote(id: string): Promise<VoiceNoteState | null>;
  /** The bot stopped waiting: mark it failed and drop the audio (only while still pending / working). */
  abandonVoiceNote(id: string, error: string): Promise<void>;
  // ---------- Julev Operator (20261015000000_operator.sql) ----------
  /** Operator audit rows that may need a Telegram notice and have not been handled yet (oldest first). */
  unsentOperatorNotices(sinceIso: string): Promise<OperatorNotice[]>;
  markOperatorNoticeSent(id: number): Promise<void>;
  /** The kill switch: no operator sends at all while on. */
  setOperatorPaused(paused: boolean): Promise<void>;
  setOperatorClientPaused(slug: string, paused: boolean): Promise<void>;
  operatorStatus(slug: string): Promise<OperatorStatus | null>;
  operatorClients(): Promise<{ slug: string; name: string }[]>;
  /** Reply drafts waiting for the CEO (pending operator_reply approvals), oldest first. */
  pendingOperatorReplies(limit: number): Promise<{ rows: BotApproval[]; total: number }>;
  // ---------- HQ Brain (20261111000000_brain_reliability.sql) ----------
  /** Brain alerts not sent yet (index lagging, device unhealthy), oldest first. */
  unsentBrainAlerts(): Promise<BrainAlert[]>;
  markBrainAlertSent(id: number): Promise<void>;
}

export interface BrainAlert { id: number; created_at: string; kind: string; text: string; sent_at: string | null }

export function createSupabaseBotDb(sb: SupabaseClient): BotDb {
  const must = <T>(res: { data: T | null; error: { message: string } | null }, what: string): T => {
    if (res.error) throw new Error(`${what}: ${res.error.message}`);
    return res.data as T;
  };
  return {
    getSettings: async () => Object.fromEntries(
      must<{ key: string; value: unknown }[]>(await sb.from('settings').select('key,value'), 'settings').map((r) => [r.key, r.value])),
    setPaused: async (paused) => { must(await sb.rpc('set_paused', { p_paused: paused, p_via: 'telegram' }), 'set_paused'); },
    unsentApprovals: async (limit) => must<BotApproval[]>(await sb.from('approvals').select(APPROVAL_COLS)
      .eq('status', 'pending').is('telegram_message_id', null).order('created_at').limit(limit), 'approvals'),
    pendingApprovals: async (limit) => {
      const res = await sb.from('approvals').select(APPROVAL_COLS, { count: 'exact' }).eq('status', 'pending').order('created_at').limit(limit);
      return { rows: must<BotApproval[]>(res, 'approvals'), total: res.count ?? 0 };
    },
    getApproval: async (id) => must<BotApproval | null>(await sb.from('approvals').select(APPROVAL_COLS).eq('id', id).maybeSingle(), 'approval'),
    setApprovalMessageId: async (id, messageId) => {
      must(await sb.from('approvals').update({ telegram_message_id: messageId }).eq('id', id).is('telegram_message_id', null), 'approval message id');
    },
    decide: async (id, decision, note) => String(must(await sb.rpc('decide_approval',
      { p_approval: id, p_decision: decision, p_note: note, p_via: 'telegram' }), 'decide_approval')),
    decidedSince: async (sinceIso) => must<BotApproval[]>(await sb.from('approvals').select(APPROVAL_COLS)
      .neq('status', 'pending').gt('decided_at', sinceIso).gt('telegram_message_id', 0).order('decided_at').limit(50), 'decided approvals'),
    unsentReports: async (sinceIso) => must<BotReport[]>(await sb.from('reports').select(REPORT_COLS)
      .in('kind', [...BROADCAST_KINDS]).is('telegram_sent_at', null).gte('created_at', sinceIso).order('created_at').limit(5), 'reports'),
    markReportSent: async (id) => {
      must(await sb.from('reports').update({ telegram_sent_at: new Date().toISOString() }).eq('id', id).is('telegram_sent_at', null), 'report sent');
    },
    unsentBudgetAlerts: async () => must<BudgetAlert[]>(await sb.from('budget_alerts').select('*')
      .is('telegram_sent_at', null).order('alert_day').order('level').limit(10), 'budget_alerts'),
    markBudgetAlertSent: async (id) => {
      must(await sb.from('budget_alerts').update({ telegram_sent_at: new Date().toISOString() }).eq('id', id).is('telegram_sent_at', null), 'budget alert sent');
    },
    unsentExternalAlerts: async (sinceIso) => must<ExternalAlert[]>(await sb.from('external_alerts')
      .select('id,source,level,title,body,url,received_at,telegram_sent_at').is('telegram_sent_at', null).gte('received_at', sinceIso)
      .order('received_at').limit(20), 'external_alerts'),
    markExternalAlertSent: async (id) => {
      must(await sb.from('external_alerts').update({ telegram_sent_at: new Date().toISOString() }).eq('id', id).is('telegram_sent_at', null), 'external alert sent');
    },
    latestReport: async (kind, date) => must<BotReport | null>(await sb.from('reports').select(REPORT_COLS)
      .eq('kind', kind).eq('report_date', date).order('created_at', { ascending: false }).limit(1).maybeSingle(), 'report'),
    reportFacts: async (date) => must<QuickFacts>(await sb.rpc('report_facts', { p_from: date, p_days: 1 }), 'report_facts'),
    spendRows: async (sinceIso) => must<SpendRow[]>(await sb.from('activity_log').select('actor,cost_usd,created_at')
      .gt('cost_usd', 0).gte('created_at', sinceIso), 'activity_log'),
    agents: async () => must<AgentLite[]>(await sb.from('agents').select('id,name,status,enabled').eq('enabled', true).order('name'), 'agents'),
    createRequest: async (r) => {
      let clientId: string | null = null;
      if (r.clientSlug) {
        const { data } = await sb.from('clients').select('id').eq('slug', r.clientSlug).eq('is_internal', false).maybeSingle();
        clientId = (data as { id: string } | null)?.id ?? null;
      }
      const row = must<{ id: string }>(await sb.from('requests')
        .insert({ source: 'telegram', raw_text: r.text, priority: r.priority, due_date: r.dueDate, client_id: clientId }).select('id').single(), 'requests');
      await sb.from('activity_log').insert({ actor: 'ceo', action: 'request.created', request_id: row.id, detail: { source: 'telegram' } });
      return { id: row.id, clientFound: clientId !== null };
    },
    createVoiceNote: async (v) => must<{ id: string }>(await sb.from('voice_notes').insert({
      chat_id: v.chatId, message_id: v.messageId, media_type: v.mediaType, seconds: v.seconds,
      audio: `\\x${Buffer.from(v.audio).toString('hex')}`, // bytea hex input through PostgREST
    }).select('id').single(), 'voice_notes').id,
    getVoiceNote: async (id) => must<VoiceNoteState | null>(await sb.from('voice_notes').select('status,text,error').eq('id', id).maybeSingle(), 'voice_notes'),
    abandonVoiceNote: async (id, error) => {
      must(await sb.from('voice_notes').update({ status: 'failed', error, audio: null }).eq('id', id).in('status', ['pending', 'working']), 'voice_notes');
    },
    unsentOperatorNotices: async (sinceIso) => {
      // operator_inbox(...) is a to-one embed (inbox_id → operator_inbox.id): PostgREST returns an object, not a list.
      const res = await sb.from('operator_actions')
        .select('id,created_at,client_slug,inbox_id,action,ok,detail,operator_inbox(sender_name,final_text,mode,error,url)')
        .is('telegram_sent_at', null).in('action', [...NOTICE_ACTIONS]).gte('created_at', sinceIso).order('id').limit(20);
      return must<OperatorNotice[]>(res as unknown as { data: OperatorNotice[] | null; error: { message: string } | null }, 'operator_actions');
    },
    markOperatorNoticeSent: async (id) => {
      must(await sb.from('operator_actions').update({ telegram_sent_at: new Date().toISOString() }).eq('id', id).is('telegram_sent_at', null), 'operator notice sent');
    },
    unsentBrainAlerts: async () => must<BrainAlert[]>(await sb.from('brain_alerts').select('id,created_at,kind,text,sent_at')
      .is('sent_at', null).order('id').limit(10), 'brain_alerts'),
    markBrainAlertSent: async (id) => {
      must(await sb.from('brain_alerts').update({ sent_at: new Date().toISOString() }).eq('id', id).is('sent_at', null), 'brain alert sent');
    },
    setOperatorPaused: async (paused) => { must(await sb.rpc('operator_set_paused', { p_paused: paused, p_via: 'telegram' }), 'operator_set_paused'); },
    setOperatorClientPaused: async (slug, paused) => {
      must(await sb.rpc('operator_set_client_paused', { p_client: slug, p_paused: paused, p_via: 'telegram' }), 'operator_set_client_paused');
    },
    operatorStatus: async (slug) => must<OperatorStatus | null>(await sb.rpc('operator_client_status', { p_client: slug }), 'operator_client_status'),
    operatorClients: async () => must<{ slug: string; name: string }[]>(await sb.from('operator_clients').select('slug,name').eq('enabled', true).order('slug'), 'operator_clients'),
    pendingOperatorReplies: async (limit) => {
      const res = await sb.from('approvals').select(APPROVAL_COLS, { count: 'exact' }).eq('status', 'pending')
        .eq('payload->>type', 'operator_reply').order('created_at').limit(limit);
      return { rows: must<BotApproval[]>(res, 'approvals'), total: res.count ?? 0 };
    },
  };
}
