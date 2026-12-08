// Outbound notifier (docs/08 "Notifications"): polls Supabase (no realtime needed) and pushes
// new approvals (with buttons), reports, and dashboard decisions (edits the Telegram message).
import type { BotDb, BrainAlert } from './db';
import { formatApproval, formatBudgetAlert, formatExternalAlert, formatReport, isQuestion } from './format';
import { approvalKeyboard, decidedKeyboard, type InlineMarkup } from './keyboard';
import { inQuietHours, parseQuietHours, shouldSendApproval } from './quiet';
import { formatOperatorNotice, isOperatorReply, OPERATOR_LABELS, shouldNotify } from './operator';
import type { BotApproval } from './types';

export interface Sender {
  send(chatId: number, html: string, markup?: InlineMarkup): Promise<number>;
  edit(chatId: number, messageId: number, html: string, markup?: InlineMarkup): Promise<void>;
}

export interface NotifierDeps {
  db: BotDb;
  sender: Sender;
  chatId: number;
  dashboardUrl: string;
  names: () => Map<string, string>;
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface NotifierState { lastDecisionSync: string }
export interface TickResult { sent: number; held: number; reports: number; synced: number; errors: number; quiet: boolean; budgetAlerts: number; operatorNotices: number; brainAlerts: number; externalAlerts: number }

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Telegram HTML for a brain alert. */
export function formatBrainAlert(a: Pick<BrainAlert, 'kind' | 'text'>, dashboardUrl: string): string {
  const title = a.kind === 'index_lagging' ? '🧠 Brain index is behind' : a.kind === 'device_unhealthy' ? '🧠 A device stopped syncing' : '🧠 Brain alert';
  return `<b>${title}</b>\n${escHtml(a.text)}\n<a href="${dashboardUrl.replace(/\/$/, '')}/brain">Open the Brain</a>`;
}

export const REPORT_LOOKBACK_MS = 36 * 3600_000;
let lastNoticeError = '';

export function tzOf(settings: Record<string, unknown>): string {
  return typeof settings.timezone === 'string' && settings.timezone ? settings.timezone : 'Asia/Manila';
}

/** Text + keyboard for an approval in its current state. */
export function renderApproval(ap: BotApproval, names: Map<string, string>, dashboardUrl: string, tz: string): { text: string; markup: InlineMarkup } {
  const text = formatApproval(ap, names, tz);
  const markup = ap.status === 'pending'
    ? approvalKeyboard(ap.id, dashboardUrl, isOperatorReply(ap)
      ? { approveLabel: OPERATOR_LABELS.approve, changesLabel: OPERATOR_LABELS.changes, rejectLabel: OPERATOR_LABELS.reject }
      : { changesLabel: isQuestion(ap) ? '✏️ Answer' : undefined })
    : decidedKeyboard(ap.id, dashboardUrl);
  return { text, markup };
}

export async function notifierTick(deps: NotifierDeps, state: NotifierState): Promise<TickResult> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((m: string) => console.log(m));
  const settings = await deps.db.getSettings();
  const tz = tzOf(settings);
  const quiet = inQuietHours(now, parseQuietHours(settings.quiet_hours), tz);
  const r: TickResult = { sent: 0, held: 0, reports: 0, synced: 0, errors: 0, quiet, budgetAlerts: 0, operatorNotices: 0, brainAlerts: 0, externalAlerts: 0 };
  const names = deps.names();

  // 1. new approvals → one message each (sent once: telegram_message_id is stored)
  for (const ap of await deps.db.unsentApprovals(20)) {
    if (!shouldSendApproval(ap, quiet)) { r.held++; continue; }
    try {
      const { text, markup } = renderApproval(ap, names, deps.dashboardUrl, tz);
      const messageId = await deps.sender.send(deps.chatId, text, markup);
      await deps.db.setApprovalMessageId(ap.id, messageId);
      r.sent++;
    } catch (e) {
      r.errors++;
      log(`[bot] could not send approval ${ap.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. digest / morning brief / weekly (held during quiet hours)
  if (!quiet) {
    for (const rep of await deps.db.unsentReports(new Date(now.getTime() - REPORT_LOOKBACK_MS).toISOString())) {
      try {
        await deps.sender.send(deps.chatId, formatReport(rep, names, deps.dashboardUrl));
        await deps.db.markReportSent(rep.id);
        r.reports++;
      } catch (e) {
        r.errors++;
        log(`[bot] could not send report ${rep.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 3. daily AI budget alerts (80% held in quiet hours; 100% always goes out). Once per day and level: the worker
  //    writes each row once, the bot marks it sent. An 80% alert superseded by that day's 100% is marked, not sent.
  const alerts = await deps.db.unsentBudgetAlerts();
  for (const a of alerts) {
    const superseded = a.level < 100 && alerts.some((b) => b.alert_day === a.alert_day && b.level >= 100);
    if (quiet && a.level < 100 && !superseded) continue;
    try {
      if (!superseded) { await deps.sender.send(deps.chatId, formatBudgetAlert(a, deps.dashboardUrl)); r.budgetAlerts++; }
      await deps.db.markBudgetAlertSent(a.id);
    } catch (e) {
      r.errors++;
      log(`[bot] could not send budget alert ${a.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4. operator notices (auto-sends, failures, blocks, a chat it can't read): any hour, each once. Rows that need no
  //    message (an approved send: you already decided it) are only marked.
  //    A failing read (e.g. the operator migration not applied yet) must not stop step 5.
  const notices = await deps.db.unsentOperatorNotices(new Date(now.getTime() - 24 * 3600_000).toISOString()).catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== lastNoticeError) log(`[bot] operator notices unavailable (logged once): ${msg}`);
    lastNoticeError = msg;
    return [];
  });
  for (const n of notices) {
    try {
      if (shouldNotify(n)) { await deps.sender.send(deps.chatId, formatOperatorNotice(n)); r.operatorNotices++; }
      await deps.db.markOperatorNoticeSent(n.id);
    } catch (e) {
      r.errors++;
      log(`[bot] could not send operator notice ${n.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4b. HQ Brain alerts (index behind the vault, a device stopped syncing): any hour, each once. A failing read (the
  //     brain migration not applied yet) must not stop step 5.
  const brainAlerts = await deps.db.unsentBrainAlerts().catch(() => []);
  for (const a of brainAlerts) {
    try {
      await deps.sender.send(deps.chatId, formatBrainAlert(a, deps.dashboardUrl));
      await deps.db.markBrainAlertSent(a.id);
      r.brainAlerts++;
    } catch (e) {
      r.errors++;
      log(`[bot] could not send brain alert ${a.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4c. alerts from other apps (Hushdesk, uptime watch): critical at any hour, the rest wait for the morning. Each once;
  //     older than a day is dropped (a stale "new error" is noise; the app's own page has it). Read errors (migration not
  //     applied yet) don't stop step 5.
  const extAlerts = await deps.db.unsentExternalAlerts(new Date(now.getTime() - 24 * 3600_000).toISOString()).catch((e) => {
    log(`[bot] external alerts unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  });
  for (const a of extAlerts) {
    if (quiet && a.level !== 'critical') continue;
    try {
      await deps.sender.send(deps.chatId, formatExternalAlert(a));
      await deps.db.markExternalAlertSent(a.id);
      r.externalAlerts++;
    } catch (e) {
      r.errors++;
      log(`[bot] could not send external alert ${a.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 5. decided in the dashboard → update the Telegram message so it is never actioned twice
  for (const ap of await deps.db.decidedSince(state.lastDecisionSync)) {
    if (ap.decided_at && ap.decided_at > state.lastDecisionSync) state.lastDecisionSync = ap.decided_at;
    if (ap.decided_via === 'telegram' || !ap.telegram_message_id) continue; // telegram decisions are edited on the spot
    try {
      const { text, markup } = renderApproval(ap, names, deps.dashboardUrl, tz);
      await deps.sender.edit(deps.chatId, ap.telegram_message_id, text, markup);
      r.synced++;
    } catch (e) {
      log(`[bot] could not update message for approval ${ap.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return r;
}
