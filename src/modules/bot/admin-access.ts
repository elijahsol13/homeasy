import { env } from '../../config/env';

export function isPrivateBotAdmin(
  userId: number | undefined,
  chat: { id: number; type: string } | undefined,
  adminIds: readonly number[] = env.ADMIN_IDS,
): boolean {
  return userId !== undefined && chat?.type === 'private' && chat.id === userId && adminIds.includes(userId);
}
