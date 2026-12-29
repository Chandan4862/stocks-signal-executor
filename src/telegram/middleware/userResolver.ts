/*
  UserResolver Middleware: Resolves Telegram chat ID → user record on every message.
  Attaches user to ctx.state.user for downstream handlers.
  Allows unregistered users to access /start and /register only.

  Ops Group and Logger Group are not user DMs:
    - Logger Group ignores commands
    - Ops Group allows admin commands without a user row
*/

import type { Context, MiddlewareFn } from "telegraf";
import type { UserRepository, UserRow } from "../../modules/user/userRepository";
import { logInfo, runWithLogContext } from "../../services/logger";
import { buildGetStartedMarkup } from "../ui/menus";
import { escapeHtml } from "../ui/messageFormatter";

/** Extend Telegraf context with user state */
export interface UserContext extends Context {
  state: {
    user: UserRow | null;
  };
}

/** Commands that don't require an existing user */
const PUBLIC_COMMANDS = ["/start", "/register"];

/** Callback prefixes allowed before a user row exists */
const PUBLIC_CALLBACK_PREFIXES = ["onb:", "menu:"];

/** Commands allowed in the Ops Group */
const OPS_COMMANDS = ["/ip_whitelist_all"];

export interface UserResolverOptions {
  loggerChatId: string;
  opsChatId?: string;
  adminUserId?: string;
}

export class UserResolverMiddleware {
  constructor(
    private userRepo: UserRepository,
    private opts: UserResolverOptions,
  ) {}

  /** Returns the Telegraf middleware function. */
  middleware(): MiddlewareFn<UserContext> {
    return async (ctx, next) => {
      const chatId = String(ctx.chat?.id ?? "");
      if (!chatId) {
        return next();
      }

      const messageText = (ctx.message as any)?.text ?? "";
      const rawCommand = messageText.split(/\s+/)[0]?.toLowerCase() ?? "";
      const command = rawCommand.startsWith("/") ? rawCommand.split("@")[0] : "";
      const callbackData = (ctx.callbackQuery as any)?.data ?? "";
      const fromId = ctx.from?.id != null ? String(ctx.from.id) : "";

      ctx.state = ctx.state || {};
      ctx.state.user = null;

      if (chatId === this.opts.loggerChatId) {
        return;
      }

      if (this.opts.opsChatId && chatId === this.opts.opsChatId) {
        if (this.opts.adminUserId && fromId !== this.opts.adminUserId) {
          await ctx.reply("❌ This command is admin-only.");
          return;
        }
        if (command && !OPS_COMMANDS.includes(command)) {
          await ctx.reply(
            "This group is for admin ops commands only.\n" +
              "Use your private chat with the bot for trading commands.",
          );
          return;
        }
        return next();
      }

      const user = await this.userRepo.findByTelegramChatId(chatId);
      ctx.state.user = user;

      return runWithLogContext({ userId: user?.id }, async () => {
        const isPublicCommand = Boolean(command && PUBLIC_COMMANDS.includes(command));
        const isPublicCallback = Boolean(
          callbackData && PUBLIC_CALLBACK_PREFIXES.some((p) => callbackData.startsWith(p)),
        );

        if (!user && !isPublicCommand && !isPublicCallback) {
          const fullName = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(" ");
          const greetingName = ctx.from?.first_name || ctx.from?.username || "";
          logInfo("UNREGISTERED_USER_ACCESS", {
            chatId,
            fromId: fromId || undefined,
            username: ctx.from?.username,
            name: fullName || undefined,
            command: command || undefined,
            callbackData: callbackData || undefined,
          });
          const greeting = greetingName
            ? `👋 <b>Welcome, ${escapeHtml(greetingName)}!</b>`
            : "👋 <b>Welcome!</b>";
          await ctx.reply(`${greeting}\n\nYou're not set up yet. Tap below to get started.`, {
            parse_mode: "HTML",
            reply_markup: buildGetStartedMarkup(),
          });
          return;
        }

        return next();
      });
    };
  }
}
