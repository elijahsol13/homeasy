import { Api, GrammyError } from 'grammy';
import { env } from '../config/env';
import type { WeeklySendResult } from './weekly-source-report.service';

/**
 * Standardized In-App Alerting Service for HomEasy.
 * Logs events to console and asynchronously delivers alerts to Telegram administrators (ADMIN_IDS).
 */
export class AlertService {
  private api: Api | null;
  private readonly adminIds: number[];

  constructor(api?: Api, adminIds?: number[]) {
    this.api = api ?? (env.BOT_TOKEN ? new Api(env.BOT_TOKEN) : null);
    this.adminIds = adminIds ?? env.ADMIN_IDS;
  }

  /**
   * Updates or registers the active grammY Bot API instance.
   */
  setApi(api: Api): void {
    this.api = api;
  }

  /** One accountable plain-text attempt. A rejected promise denotes an uncertain outcome. */
  async sendWeeklySourceReport(recipient: number, body: string): Promise<WeeklySendResult> {
    if (!this.api || !Number.isSafeInteger(recipient) || recipient <= 0) return { status: 'failed' };
    try {
      await this.api.sendMessage(recipient, body);
      return { status: 'sent' };
    } catch (error) {
      if (error instanceof GrammyError) {
        const seconds = error.parameters.retry_after;
        if (error.error_code === 429 && typeof seconds === 'number' && Number.isSafeInteger(seconds * 1000) && seconds > 0) {
          return { status: 'retry', retryAfterMs: seconds * 1000 };
        }
        return { status: 'failed' };
      }
      throw new Error('Weekly report delivery uncertain');
    }
  }

  /**
   * Internal broadcaster: sends formatted HTML message to all configured administrators.
   */
  private async broadcast(prefix: string, message: string): Promise<boolean> {
    const formatted = `${prefix} ${message}`;

    if (!this.api && env.BOT_TOKEN) {
      try {
        this.api = new Api(env.BOT_TOKEN);
      } catch {
        console.warn('[AlertService] Failed to initialize fallback Api client');
      }
    }

    if (!this.api || this.adminIds.length === 0) {
      return false;
    }

    let delivered = false;
    for (const adminId of this.adminIds) {
      try {
        await this.api.sendMessage(adminId, formatted, { parse_mode: 'HTML' });
        delivered = true;
      } catch {
        console.warn(`[AlertService] Failed to deliver alert to admin ${adminId}`);
      }
    }
    return delivered;
  }

  /**
   * Informational alert: duplicates to console.info and broadcasts to admins.
   */
  async info(msg: string): Promise<void> {
    console.info(`ℹ️ [INFO] ${msg}`);
    await this.broadcast('ℹ️ [INFO]', msg);
  }

  /**
   * Warning alert: duplicates to console.warn and broadcasts to admins.
   */
  async warn(msg: string): Promise<void> {
    await this.warnWithDeliveryResult(msg);
  }

  /** Reports whether at least one Telegram administrator received the warning. */
  async warnWithDeliveryResult(msg: string): Promise<boolean> {
    console.warn(`⚠️ [WARN] ${msg}`);
    return this.broadcast('⚠️ [WARN]', msg);
  }

  /**
   * Critical operational alert: duplicates to console.error and broadcasts to admins.
   */
  async critical(msg: string): Promise<void> {
    console.error(`🚨 [CRITICAL] ${msg}`);
    await this.broadcast('🚨 [CRITICAL]', msg);
  }

  async reviewProperty(propertyId: number, message: string): Promise<void> {
    if (!this.api || this.adminIds.length === 0) return;
    for (const adminId of this.adminIds) {
      try {
        await this.api.sendMessage(adminId, message, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[
              { text: 'Approve', callback_data: `cb:admin:review:approve:${propertyId}` },
              { text: 'Reject', callback_data: `cb:admin:review:reject:${propertyId}` },
            ]],
          },
        });
      } catch {
        console.warn(`[AlertService] Failed to deliver review #${propertyId} to admin ${adminId}`);
      }
    }
  }

  /** A single accountable Telegram attempt for a canonical review delivery. */
  async sendCanonicalPending(telegramId: number, title: string, publicRef: string): Promise<void> {
    if (!this.api) throw new Error('Telegram API is not configured');
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const message = `🏠 <b>Новое объявление ожидает модерации</b>\n\n` +
      `Название: ${escape(title.slice(0, 180))}\nID: <code>${escape(publicRef)}</code>\n\n` +
      'Откройте Mini App → Фильтры → Pending.';
    await this.api.sendMessage(telegramId, message, { parse_mode: 'HTML' });
  }
}

