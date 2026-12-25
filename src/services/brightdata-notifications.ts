export function brightDataNotificationRecipient(jobChatId: number, reportRecipient?: string): number | undefined {
  if (Number.isSafeInteger(jobChatId) && jobChatId !== 0) return jobChatId;
  if (!reportRecipient || !/^[1-9][0-9]*$/.test(reportRecipient)) return undefined;
  const recipient = Number(reportRecipient);
  return Number.isSafeInteger(recipient) ? recipient : undefined;
}
