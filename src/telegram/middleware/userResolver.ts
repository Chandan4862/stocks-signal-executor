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
import { runWithLogContext } from "../../services/logger";

/** Extend Telegraf context with user state */
export interface UserContext extends Context {
  state: {
    user: UserRow | null;
  };
}

/** Commands that don't require an existing user */
const PUBLIC_COMMANDS = ["/start", "/register"];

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
      const command = messageText.split(" ")[0]?.toLowerCase();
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
        if (!user && !PUBLIC_COMMANDS.includes(command)) {
          await ctx.reply(
            "👋 Welcome! You're not registered yet.\n" +
              "Send /start to begin setting up your trading account.",
          );
          return;
        }

        return next();
      });
    };
  }
}
