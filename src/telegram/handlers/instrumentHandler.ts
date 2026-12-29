/*
  InstrumentHandler: Interactive Telegram menu for selecting which
  `recos.instrument_type` categories a user wants trade alerts for,
  plus Alerts-Only pause/resume toggle callbacks.
*/

import type { Pool } from "pg";
import type { UserContext } from "../middleware/userResolver";
import type { UserService } from "../../modules/user/userService";
import {
  InstrumentPreferenceService,
  normalizeInstrumentType,
} from "../../services/instrumentPreferenceService";
import { CALLBACKS, buildInstrumentPickerMenu, buildMainMenu } from "../ui/menus";
import { formatInstrumentLabel } from "../ui/messageFormatter";

export class InstrumentHandler {
  private prefService: InstrumentPreferenceService;

  constructor(
    pool: Pool,
    private userService: UserService,
  ) {
    this.prefService = new InstrumentPreferenceService(pool);
  }

  /** /instruments — Show interactive instrument toggle menu */
  async handleInstruments(ctx: UserContext, edit = false, isOnboarding = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    const types = await this.prefService.getAvailableInstrumentTypes();
    const enabledSet = await this.prefService.getUserEnabledInstruments(user.id);
    const screen = buildInstrumentPickerMenu({ types, enabledSet, isOnboarding });

    if (edit) {
      await this.editOrSend(ctx, screen);
      return;
    }
    await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  /** Handles inst:* callbacks */
  async handleCallback(ctx: UserContext, data: string): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (data === CALLBACKS.INST_MENU) {
      await this.safeAnswer(ctx);
      await this.handleInstruments(ctx, true, false);
      return;
    }

    if (data === CALLBACKS.INST_DONE) {
      await this.safeAnswer(ctx, "Preferences saved!");
      const fresh = (await this.userService.findById(user.id)) ?? user;
      ctx.state.user = fresh;
      await this.editOrSend(ctx, buildMainMenu(fresh));
      return;
    }

    if (data.startsWith(CALLBACKS.INST_TOGGLE_PREFIX)) {
      const rawType = data.slice(CALLBACKS.INST_TOGGLE_PREFIX.length);
      const type = normalizeInstrumentType(rawType);
      const available = await this.prefService.getAvailableInstrumentTypes();
      if (!type || !available.includes(type)) {
        await this.safeAnswer(ctx, "Unknown instrument type.");
        return;
      }

      const nowEnabled = await this.prefService.toggleInstrument(user.id, type);
      await this.safeAnswer(
        ctx,
        `${formatInstrumentLabel(type)} ${nowEnabled ? "enabled" : "disabled"}.`,
      );

      const enabledSet = await this.prefService.getUserEnabledInstruments(user.id);
      await this.editOrSend(
        ctx,
        buildInstrumentPickerMenu({
          types: available,
          enabledSet,
          isOnboarding: this.isOnboardingMessage(ctx),
        }),
      );
      return;
    }

    if (data === CALLBACKS.INST_ALL || data === CALLBACKS.INST_NONE) {
      const enable = data === CALLBACKS.INST_ALL;
      const available = await this.prefService.getAvailableInstrumentTypes();
      await this.prefService.setAll(user.id, available, enable);
      await this.safeAnswer(ctx, enable ? "All instruments enabled." : "All instruments cleared.");

      const enabledSet = await this.prefService.getUserEnabledInstruments(user.id);
      await this.editOrSend(
        ctx,
        buildInstrumentPickerMenu({
          types: available,
          enabledSet,
          isOnboarding: this.isOnboardingMessage(ctx),
        }),
      );
    }
  }

  /** Handles alr:enable / alr:disable callbacks for Alerts-Only users */
  async handleAlertToggle(ctx: UserContext, data: string): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    const enable = data === CALLBACKS.ALERTS_ENABLE;
    await this.userService.setAlertsEnabled(user.id, enable);
    user.alerts_enabled = enable;

    await this.safeAnswer(ctx, enable ? "Alerts enabled." : "Alerts paused.");
    await this.editOrSend(ctx, buildMainMenu(user));
  }

  private isOnboardingMessage(ctx: UserContext): boolean {
    const rows = (ctx.callbackQuery as any)?.message?.reply_markup?.inline_keyboard ?? [];
    return rows.some((row: any[]) =>
      row.some((btn: any) => btn.callback_data === CALLBACKS.INST_DONE),
    );
  }

  private async editOrSend(
    ctx: UserContext,
    screen: { text: string; parseMode: "HTML"; replyMarkup: any },
  ): Promise<void> {
    const cbMsgId = (ctx.callbackQuery as any)?.message?.message_id;
    if (cbMsgId) {
      try {
        await ctx.editMessageText(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      } catch {}
    }
    await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  private async safeAnswer(ctx: UserContext, text?: string): Promise<void> {
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text);
      }
    } catch {}
  }
}
